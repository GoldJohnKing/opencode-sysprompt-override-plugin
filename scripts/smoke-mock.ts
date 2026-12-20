// @ts-nocheck
/**
 * Smoke 2: Real opencode + mock LLM provider (OpenCode V2).
 *
 * Proves opencode V2 loads our plugin via .opencode/plugins/ auto-discovery
 * and that the default entry delivery puts the rule text into the model's
 * system prompt as a context block, without spending money or requiring an
 * API key.
 *
 * Algorithm:
 *  1. Build dist/index.js if missing (SDK kept external).
 *  2. Spin up a local HTTP mock server on a random port that speaks the
 *     OpenAI Chat Completions API (SSE streaming response).
 *  3. Create a temp project dir T with:
 *       T/.opencode/plugins/spo/index.js        (copy of dist/index.js)
 *       T/node_modules/@opencode/plugin         (symlink to the repo's copy)
 *       T/.opencode/system-prompts.json         (replace rule with nonce)
 *       T/opencode.json                         (V2 providers config -> mock)
 *  4. Spawn `opencode run --standalone --format json --model mock/mock-model "hello"`
 *     with cwd=T and an isolated HOME/XDG sandbox so the developer's global
 *     config and global plugins never load.
 *  5. After opencode exits (or timeout), assert the mock server received a
 *     request whose system message carries the nonce (string or parts array).
 *  6. Cleanup server + temp dirs.
 *  7. Exit 0 on success, non-zero on failure.
 *
 * Run via: make smoke-mock
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, copyFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { createServer } from "node:http"
import { spawn } from "node:child_process"

// ----- helpers ---------------------------------------------------------------

const TIMEOUT_MS = 120_000

// Resolve opencode binary
const OPENCODE_BIN = (() => {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN
  return "opencode"
})()

const repoRoot = join(import.meta.dir, "..")
const distBundle = join(repoRoot, "dist", "index.js")

class SmokeFailure extends Error {}

// Throws instead of exiting so the finally block can clean up the temp dirs.
function fail(msg: string): never {
  throw new SmokeFailure(msg)
}
function ok(msg: string) { console.log(`[smoke-mock] OK: ${msg}`) }
function log(msg: string) { console.log(`[smoke-mock] ${msg}`) }

// ----- 1. Build if needed ----------------------------------------------------

log("building dist/index.js...")
{
  const build = spawnSync(
    "bun",
    ["build", "src/index.ts", "--target=bun", "--outdir=dist", "--format=esm", "--external", "@opencode/plugin"],
    { cwd: repoRoot, stdio: "inherit" },
  )
  if (build.status !== 0) fail("bun build failed")
}
ok("dist/index.js built")

// ----- 2. Spin up mock server ------------------------------------------------

// Buffer to collect received request bodies.
const receivedBodies: any[] = []

async function readBody(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", (chunk: Buffer) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

const server = createServer(async (req: any, res: any) => {
  // Accept any POST to any path under /v1/
  if (req.method === "POST") {
    const body = await readBody(req)
    let parsed: any = null
    try { parsed = JSON.parse(body) } catch { /* ignore */ }
    if (parsed) receivedBodies.push(parsed)
    log(`mock received POST ${req.url} — messages: ${parsed?.messages?.length ?? "?"}`)

    // Return a minimal streaming (SSE) chat completion response. The V2
    // openai-compatible protocol layer parses responses as streams, so a plain
    // JSON completion fails with "stream ended without finish_reason".
    const chunk = (delta: any, finish_reason: any) => JSON.stringify({
      id: "chatcmpl-mock-1",
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "mock-model",
      choices: [
        {
          index: 0,
          delta,
          finish_reason,
        },
      ],
    })
    const sse = [
      `data: ${chunk({ role: "assistant", content: "Mock response from smoke test." }, null)}`,
      `data: ${chunk({}, "stop")}`,
      "data: [DONE]",
      "",
    ].join("\n\n")
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "close",
    })
    res.end(sse)
    return
  }

  // GET /v1/models — some providers probe this
  if (req.method === "GET" && req.url?.includes("/models")) {
    const payload = JSON.stringify({
      object: "list",
      data: [{ id: "mock-model", object: "model", created: 0, owned_by: "mock" }],
    })
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Connection": "close",
    })
    res.end(payload)
    return
  }

  res.writeHead(404, { "Connection": "close" })
  res.end()
})

// Bind to port 0 (random) and wait for it to be ready.
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const addr = server.address() as { port: number }
const mockPort = addr.port
// unref() so the server doesn't prevent Bun from exiting
server.unref()
ok(`mock server listening on http://127.0.0.1:${mockPort}`)

// ----- 3. Create temp project dir --------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), "smoke-mock-"))
const fakeHome = mkdtempSync(join(tmpdir(), "smoke-mock-home-"))
log(`temp project: ${tmp}`)
log(`sandbox HOME: ${fakeHome}`)

const opencodeDir = join(tmp, ".opencode")
const pluginDir = join(opencodeDir, "plugins", "spo")
mkdirSync(pluginDir, { recursive: true })

async function cleanup() {
  rmSync(tmp, { recursive: true, force: true })
  rmSync(fakeHome, { recursive: true, force: true })
  log(`cleaned up ${tmp}`)
  server.closeAllConnections?.()
  server.close()
}

let failed = false
try {
  // Pre-seed node_modules so the bundle's external @opencode/plugin import
  // resolves from the temp project. (If the V2 loader supplies the SDK itself,
  // the symlink is simply unused.)
  const nmDir = join(tmp, "node_modules", "@opencode")
  mkdirSync(nmDir, { recursive: true })
  const pluginSrc = join(repoRoot, "node_modules", "@opencode", "plugin")
  if (existsSync(pluginSrc)) {
    symlinkSync(pluginSrc, join(nmDir, "plugin"))
    ok("symlinked @opencode/plugin into temp node_modules")
  }

  // Copy plugin bundle (V2 discovers direct .js files under .opencode/plugins/).
  const pluginDest = join(pluginDir, "index.js")
  copyFileSync(distBundle, pluginDest)
  ok("copied plugin to " + pluginDest)

  // Write system-prompts.json with a unique nonce.
  const nonce = `SMOKE-MOCK-MARKER-${Date.now()}`
  writeFileSync(
    join(opencodeDir, "system-prompts.json"),
    JSON.stringify({
      rules: [{ match: {}, mode: "replace", prompt: nonce }],
    }, null, 2),
  )
  ok(`wrote system-prompts.json with nonce: ${nonce}`)

  // Write opencode.json with a custom provider pointing at the mock server
  // (V2 providers format).
  const opencodeConfig = {
    $schema: "https://opencode.ai/config.json",
    providers: {
      mock: {
        name: "Mock LLM",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `http://127.0.0.1:${mockPort}/v1`,
          apiKey: "mock-key",
        },
        models: {
          "mock-model": {
            name: "Mock Model",
          },
        },
      },
    },
  }
  writeFileSync(join(tmp, "opencode.json"), JSON.stringify(opencodeConfig, null, 2))
  ok("wrote opencode.json with mock provider config")

  // ----- 4. Spawn opencode asynchronously (so mock server handles requests) ----

  log(`spawning: ${OPENCODE_BIN} run --standalone --format json --model mock/mock-model "hello"`)

  const stdoutLines: string[] = []
  const stderrLines: string[] = []

  const opencodeProcess = spawn(
    OPENCODE_BIN,
    [
      "run",
      "--standalone",
      "--format", "json",
      "--model", "mock/mock-model",
      "hello",
    ],
    {
      cwd: tmp,
      env: (() => {
        const env: Record<string, string> = { ...process.env }
        // Drop OPENCODE_* so a developer's shell cannot point the child at a
        // different config (e.g. OPENCODE_SYSTEM_PROMPT_CONFIG).
        for (const key of Object.keys(env)) {
          if (key.startsWith("OPENCODE_")) delete env[key]
        }
        // Sandbox home so the developer's real global config and global
        // plugins (superpowers, etc.) never load in the smoke run.
        env.HOME = fakeHome
        env.XDG_CONFIG_HOME = join(fakeHome, ".config")
        env.XDG_DATA_HOME = join(fakeHome, ".local", "share")
        env.XDG_CACHE_HOME = join(fakeHome, ".cache")
        return env
      })(),
      stdio: ["pipe", "pipe", "pipe"],
    },
  )

  // Close stdin immediately — non-TTY stdin without EOF hangs some CLIs.
  opencodeProcess.stdin?.end()

  opencodeProcess.stdout?.on("data", (chunk: Buffer) => {
    stdoutLines.push(chunk.toString())
  })
  opencodeProcess.stderr?.on("data", (chunk: Buffer) => {
    stderrLines.push(chunk.toString())
  })

  // Wait for opencode to finish (with timeout).
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      opencodeProcess.kill("SIGTERM")
      resolve(null) // null = timed out
    }, TIMEOUT_MS)

    opencodeProcess.on("exit", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
    opencodeProcess.on("error", (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })

  const stdout = stdoutLines.join("")
  const stderr = stderrLines.join("")

  if (exitCode === null) {
    log(`opencode stderr:\n${stderr.slice(0, 3000)}`)
    log(`opencode stdout:\n${stdout.slice(0, 3000)}`)
    fail(`opencode timed out after ${TIMEOUT_MS}ms`)
  }

  if (exitCode !== 0) {
    log(`opencode stderr:\n${stderr.slice(0, 3000)}`)
    log(`opencode stdout:\n${stdout.slice(0, 3000)}`)
    fail(`opencode exited with status ${exitCode}`)
  }

  ok("opencode exited successfully")
  log(`received ${receivedBodies.length} request(s) at mock server`)

  // ----- 5. Assert nonce in captured requests ----------------------------------

  if (receivedBodies.length === 0) {
    log(`opencode stdout:\n${stdout.slice(0, 3000)}`)
    log(`opencode stderr:\n${stderr.slice(0, 3000)}`)
    fail("mock server received zero requests — opencode may not have called the LLM")
  }

  let found = false
  for (const body of receivedBodies) {
    if (!Array.isArray(body.messages)) continue
    for (const msg of body.messages) {
      if (msg.role !== "system") continue
      // The OpenAI-compatible protocol serializes content either as a plain
      // string or as an array of parts with text fields.
      let text = ""
      if (typeof msg.content === "string") {
        text = msg.content
      } else if (Array.isArray(msg.content)) {
        text = msg.content.map((p: any) => p?.text ?? "").join("\n")
      }
      // The request that carries the nonce must carry it inside the plugin's
      // context block. A regression to plain system-prompt mutation would
      // append the nonce without the wrapper and fail here.
      if (text.includes(nonce)) {
        if (text.includes('<context key="sysprompt-override.0">')) {
          found = true
          ok(`nonce found inside the context block: "${nonce}"`)
        } else {
          log(`nonce present but the context wrapper is missing: ${JSON.stringify(text.slice(0, 200))}`)
        }
        break
      }
    }
    if (found) break
  }

  if (!found) {
    log("captured request bodies:")
    for (const b of receivedBodies) {
      log(JSON.stringify(b.messages ?? b, null, 2))
    }
    log(`opencode stderr:\n${stderr.slice(0, 3000)}`)
    fail(`nonce "${nonce}" not found in any system message received by mock server`)
  }


} catch (err) {
  if (err instanceof SmokeFailure) {
    console.error(`\n[smoke-mock] FAIL: ${err.message}`)
  } else {
    console.error("\n[smoke-mock] FAIL: unexpected error:", err)
  }
  failed = true
} finally {
  // ----- 6. Cleanup ------------------------------------------------------------
  await cleanup()
}

if (failed) process.exit(1)
log("smoke-mock PASSED")
process.exit(0)
