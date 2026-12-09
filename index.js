/**
 * dsh-session-better-toolbar —— 宿主半区
 *
 * 职责：给浏览器半区的「重启」按钮提供三件事：
 *   1. 桌面能力检测（只有 DSH Desktop 才允许重启）；
 *   2. 重启前的标记文件（新进程起来后用它弹「已重启」）；
 *   3. 在 DSH 进程树之外拉起 relaunch.ps1，由它杀掉客户端并重新启动。
 *
 * 为什么不直接 process.exit()：Desktop 的 Host 是 Electron 主进程的子进程，
 * Host 退出会触发主进程的恢复弹窗，而不是干净的重启；插件也没有重启 IPC 可用。
 * 因此用 WMI Win32_Process.Create 起一个不属于本进程树的 worker，再由它操作。
 *
 * 所有入口吞异常：最坏结果是按钮提示失败，绝不能让 Host 启动失败。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = 'dsh-session-better-toolbar'
const ROUTE = '/session-better-toolbar'
const PENDING = 'restart-pending.json'
const ARMED = 'restart-armed.json'
const LAUNCHED = 'restart-launched.json'
const BOOT_LOG = 'boot.log'
const MARKER_TTL_MS = 5 * 60_000
const GUARD_MS = 15_000
const ARM_TIMEOUT_MS = 6_000
const MAX_BODY_BYTES = 16 * 1024

function profileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const roots = join(home, 'profiles')
  try {
    for (const entry of readdirSync(roots, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (!existsSync(join(roots, entry.name, 'package.json'))) continue
      if (existsSync(join(roots, entry.name, 'node_modules', PLUGIN))) return join(roots, entry.name)
    }
  } catch {
    /* 探测失败继续回退 */
  }
  return join(home, 'profiles', 'desktop')
}

function dataDir() {
  return join(profileDir(), 'data', PLUGIN)
}

function ensureDataDir() {
  try {
    mkdirSync(dataDir(), { recursive: true })
  } catch {
    /* 目录建不出来时写日志也会失败，忽略 */
  }
}

function trace(label) {
  try {
    ensureDataDir()
    appendFileSync(join(dataDir(), BOOT_LOG), new Date().toISOString() + ' ' + label + '\n', 'utf8')
  } catch {
    /* 日志失败不影响功能 */
  }
}

function readJson(name) {
  try {
    const value = JSON.parse(readFileSync(join(dataDir(), name), 'utf8'))
    return value !== null && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function writeJson(name, value) {
  ensureDataDir()
  const target = join(dataDir(), name)
  const tmp = target + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, target)
}

function removeFile(name) {
  try {
    unlinkSync(join(dataDir(), name))
  } catch {
    /* 不存在就算了 */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.length)
  })
  res.end(body)
}

/**
 * 桌面能力检测：必须是 Electron Node 模式、通过 IPC 挂在主进程下的 Host，
 * 且 process.execPath 就是客户端 exe。
 * @returns {{ desktop: boolean, exe: string, mainPid: number }}
 */
function desktopInfo() {
  const exe = typeof process.execPath === 'string' ? process.execPath : ''
  const mainPid = Number.isInteger(process.ppid) ? process.ppid : 0
  const electron = typeof process.versions.electron === 'string'
  const ipc = typeof process.send === 'function' && process.connected !== false
  const nodeMode = process.env.ELECTRON_RUN_AS_NODE === '1'
  const usableExe = exe !== '' && /\.exe$/i.test(exe) && existsSync(exe)
  return { desktop: electron && ipc && nodeMode && usableExe && mainPid > 1, exe, mainPid }
}

/**
 * 只允许本机页面调用：拒绝 cross-site，Host 必须是回环或客户端自定义协议。
 * @param {import('node:http').IncomingMessage} req
 * @returns {number|undefined} 拒绝状态码
 */
function trustRejection(req) {
  const site = String(req.headers['sec-fetch-site'] ?? '')
  if (site === 'cross-site') return 403
  const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '')
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return undefined
  const origin = String(req.headers.origin ?? '')
  if (origin === '' || origin === 'null' || origin === 'dsh-app://app') return undefined
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return undefined
  return 403
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 有 pending 且 worker 已成功拉起（launched 不早于 pending）才算一次待确认的重启。 */
function pendingRestart() {
  const pending = readJson(PENDING)
  if (pending === null || typeof pending.at !== 'number') {
    removeFile(PENDING)
    removeFile(ARMED)
    removeFile(LAUNCHED)
    return null
  }
  const age = Date.now() - pending.at
  const launched = readJson(LAUNCHED)
  if (age < MARKER_TTL_MS && launched !== null && typeof launched.at === 'number' && launched.at >= pending.at) {
    return new Date(pending.at).toISOString()
  }
  if (age >= MARKER_TTL_MS) {
    removeFile(PENDING)
    removeFile(ARMED)
    removeFile(LAUNCHED)
  }
  return null
}

/**
 * 在 DSH 进程树之外拉起 relaunch.ps1。
 * 用 WMI Win32_Process.Create：它由 WmiPrvSE 创建进程，客户端退出时不会连带杀掉 worker。
 * worker 启动后会先写 armed 文件，宿主看到 armed 才认为这次重启真的会执行。
 */
async function startWorker(info) {
  const dir = dataDir()
  ensureDataDir()
  removeFile(ARMED)
  removeFile(LAUNCHED)
  const worker = fileURLToPath(new URL('./relaunch.ps1', import.meta.url))
  if (!existsSync(worker)) throw new Error('找不到 relaunch.ps1')

  const argsPath = join(dir, 'relaunch-args.json')
  writeJson('relaunch-args.json', {
    hostPid: process.pid,
    mainPid: info.mainPid,
    appExe: info.exe,
    armedPath: join(dir, ARMED),
    launchedPath: join(dir, LAUNCHED),
    logPath: join(dir, 'relaunch.log')
  })

  const commandLine = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "'
    + worker + '" -ArgsFile "' + argsPath + '"'
  const script = [
    '$ErrorActionPreference = "Stop"',
    "$cl = '" + commandLine.replace(/'/g, "''") + "'",
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl }',
    'if ($r.ReturnValue -ne 0) { throw ("WMI Create failed: " + $r.ReturnValue) }'
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')

  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stdout?.on('data', () => {})
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-2000)
  })
  child.on('error', (error) => {
    stderr = (stderr + ' ' + String(error && error.message)).slice(-2000)
  })
  child.unref?.()

  const deadline = Date.now() + ARM_TIMEOUT_MS
  while (Date.now() < deadline) {
    await sleep(120)
    if (existsSync(join(dir, ARMED))) {
      trace('restart worker armed; mainPid=' + String(info.mainPid) + ' hostPid=' + String(process.pid))
      return
    }
  }
  throw new Error('重启 worker 未就绪' + (stderr.trim() === '' ? '' : '：' + stderr.trim().slice(0, 300)))
}

/**
 * 挂载 HTTP 路由；返回清理函数。
 * @param {object} ctx
 * @param {object} webServer
 */
function registerRoutes(ctx, webServer) {
  const disposers = []
  const route = (path, handler) => {
    disposers.push(webServer.register({ kind: 'exact', path: ROUTE + path, handler }))
  }

  route('/status', async (req, res) => {
    const rejected = trustRejection(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false })
      return
    }
    try {
      let agents = null
      try {
        agents = ctx.get('agents')
      } catch {
        agents = null
      }
      const list = agents !== null && typeof agents.list === 'function' ? agents.list() : []
      let running = 0
      for (const agent of list) {
        try {
          if (agent !== null && agent !== undefined && agent.status === 'running') running += 1
        } catch {
          /* one agent must not break the count */
        }
      }
      sendJson(res, 200, { ok: true, running, total: list.length })
    } catch (error) {
      sendJson(res, 500, { ok: false, message: String((error && error.message) || error) })
    }
  })

  route('/state', async (req, res) => {
    const rejected = trustRejection(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false })
      return
    }
    try {
      const info = desktopInfo()
      sendJson(res, 200, {
        ok: true,
        desktop: info.desktop,
        canRestart: info.desktop,
        pendingRestart: pendingRestart()
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, message: String((error && error.message) || error) })
    }
  })

  route('/restart', async (req, res) => {
    const rejected = trustRejection(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false })
      return
    }
    if (String(req.headers['x-dsh-session-better-toolbar'] ?? '') !== '1') {
      sendJson(res, 403, { ok: false, message: '缺少确认头' })
      return
    }
    try {
      await readBody(req)
    } catch {
      /* 空 body 也可以 */
    }
    const info = desktopInfo()
    if (!info.desktop) {
      sendJson(res, 409, { ok: false, message: '当前环境不支持重启（仅 DSH Desktop）' })
      return
    }
    const pending = readJson(PENDING)
    if (pending !== null && typeof pending.at === 'number' && Date.now() - pending.at < GUARD_MS) {
      sendJson(res, 409, { ok: false, message: '已经在重启了' })
      return
    }
    writeJson(PENDING, { at: Date.now(), hostPid: process.pid, mainPid: info.mainPid })
    trace('restart requested')
    try {
      await startWorker(info)
      sendJson(res, 200, { ok: true })
    } catch (error) {
      removeFile(PENDING)
      removeFile(ARMED)
      trace('restart worker failed: ' + String((error && error.message) || error))
      sendJson(res, 500, { ok: false, message: String((error && error.message) || error) })
    }
  })

  route('/ack', async (req, res) => {
    const rejected = trustRejection(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false })
      return
    }
    removeFile(PENDING)
    removeFile(ARMED)
    removeFile(LAUNCHED)
    trace('restart ack')
    sendJson(res, 200, { ok: true })
  })

  route('/diag', async (req, res) => {
    const rejected = trustRejection(req)
    if (rejected !== undefined) {
      sendJson(res, rejected, { ok: false })
      return
    }
    const info = desktopInfo()
    let logTail = ''
    try {
      logTail = readFileSync(join(dataDir(), 'relaunch.log'), 'utf8').slice(-1500)
    } catch {
      logTail = ''
    }
    sendJson(res, 200, {
      ok: true,
      plugin: PLUGIN,
      version: '0.1.0',
      desktop: info.desktop,
      exe: info.exe,
      mainPid: info.mainPid,
      hostPid: process.pid,
      pending: readJson(PENDING),
      armed: existsSync(join(dataDir(), ARMED)),
      launched: readJson(LAUNCHED),
      logTail
    })
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* 清理失败忽略 */
      }
    }
  }
}

export const name = PLUGIN

export function apply(ctx) {
  trace('apply() enter; hasElectron=' + String(typeof process.versions.electron === 'string'))
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        let webServer
        try {
          webServer = scope === null || scope === undefined ? undefined : scope.webServer
        } catch {
          webServer = undefined
        }
        if (webServer === undefined) {
          try {
            webServer = ctx.get('webServer')
          } catch {
            webServer = undefined
          }
        }
        if (webServer === undefined || typeof webServer.register !== 'function') {
          trace('webServer missing in inject callback')
          return
        }
        const dispose = registerRoutes(ctx, webServer)
        ctx.effect(() => dispose, 'refresh-restart: routes')
        trace('routes registered')
      } catch (error) {
        trace('route registration failed: ' + String((error && error.stack) || error))
      }
    })
  } catch (error) {
    trace('ctx.inject failed: ' + String((error && error.message) || error))
  }
}

/** 只给离线单测用。 */
export const __test = { desktopInfo, pendingRestart, trustRejection }
