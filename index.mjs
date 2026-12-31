// magpie-plugin-agnes — 复刻 magpie 社区版 Agnes AI 插件（v0.1.14，
// 源仓库已 404）并加上生图生视频模型。自写实现，只参考公开协议事实。
//
// 公开查证结论（2026-12-31）：
// - 国际版 OpenAI 兼容端点 https://apihub.agnes-ai.com/v1，Bearer API Key
//   鉴权（官方 MODEL_CATALOG / wiki.agnes-ai.com FAQ）。
// - 文本 POST /v1/chat/completions；生图 POST /v1/images/generations
//   （agnes-image-2.0/2.1-flash，另有 2.5）；生视频 POST /v1/videos，
//   结果轮询 GET https://apihub.agnes-ai.com/agnesapi?video_id=<id>。
// - 无公开的程序化用量/配额接口（用量只在控制台 Dashboard 显示）；
//   原社区版能显示 Token Plan/Agent Plan 用量与美元余额，应是读浏览器
//   会话调控制台内部接口，确切机制无公开记录，本插件不编造。
// - 浏览器登录：原版读本机浏览器（Chrome/Edge/Chromium/Brave）会话，
//   手机上做不到。本插件改为「浏览器打开平台登录页 + 粘贴 API Key /
//   会话 token」兜底，未实测，见 README。
// - 中国站 agnes-ai.cn 为单独提供商 agnes-cn，API Key 登录；其 API
//   域名无公开确认值，options.cnBaseUrl 可覆盖，默认同国际版端点。

const PROVIDER_ID = "agnes"
const CN_PROVIDER_ID = "agnes-cn"
const API_BASE = "https://apihub.agnes-ai.com/v1"
const PLATFORM_URL = "https://platform.agnes-ai.com/"
// 自绘 A 字标记（与 icon.svg 同图），auth 钩子 icon 供宿主显示。
const ICON = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20rx%3D%2214%22%20fill%3D%22%23111827%22%2F%3E%3Cpath%20d%3D%22M32%2012%20L50%2052%20H41%20L32%2030%20L23%2052%20H14%20Z%22%20fill%3D%22%23fff%22%2F%3E%3Crect%20x%3D%2225%22%20y%3D%2242%22%20width%3D%2214%22%20height%3D%224%22%20fill%3D%22%23fff%22%2F%3E%3C%2Fsvg%3E"

// 默认文本模型（公开目录已知型号；provider.models 会动态发现并合并，
// 发现失败时回退此列表。型号可用性以账号为准，待真机验证）。
const TEXT_MODELS = {
  "agnes-3.0-flash": { name: "Agnes 3.0 Flash", context: 512000, output: 65536 },
  "agnes-2.5-flash": { name: "Agnes 2.5 Flash", context: 512000, output: 65536 },
  "agnes-2.5-pro-beta": { name: "Agnes 2.5 Pro Beta", context: 512000, output: 65536 },
}

// 生图模型：选择器别名 gpt-image-agnes-*，实际请求还原 agnes-image-*
// （公开记录的别名规则，与 magpie 图片入口的识别方式一致）。
const IMAGE_MODELS = {
  "gpt-image-agnes-2.0-flash": { name: "Agnes Image 2.0 Flash（生图）" },
  "gpt-image-agnes-2.1-flash": { name: "Agnes Image 2.1 Flash（生图）" },
  "gpt-image-agnes-2.5-flash": { name: "Agnes Image 2.5 Flash（生图）" },
}

const VIDEO_MODELS = {
  "agnes-video-2.5": { name: "Agnes Video 2.5（生视频）" },
  "agnes-video-2.5-flash": { name: "Agnes Video 2.5 Flash（生视频，720P 4-12 秒）" },
}

function imageUpstreamModel(id) {
  return typeof id === "string" && id.startsWith("gpt-image-agnes-")
    ? `agnes-image-${id.slice("gpt-image-agnes-".length)}`
    : id
}

// 模型条目最小字段集（与 DSH Go 上正常工作的插件形状一致）。
function textEntry(spec) {
  return {
    name: spec.name,
    reasoning: true,
    attachment: true,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    limit: { context: spec.context, output: spec.output },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  }
}
function imageEntry(spec) {
  return {
    name: spec.name,
    reasoning: false,
    attachment: true,
    tool_call: false,
    modalities: { input: ["text", "image"], output: ["image"] },
    limit: { context: 0, output: 0 },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  }
}
function videoEntry(spec) {
  return {
    name: spec.name,
    reasoning: false,
    attachment: true,
    tool_call: false,
    modalities: { input: ["text", "image"], output: ["video"] },
    limit: { context: 0, output: 0 },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  }
}

function allModels(discovered) {
  const out = {}
  for (const [id, spec] of Object.entries(TEXT_MODELS)) out[id] = textEntry(spec)
  for (const id of discovered ?? []) {
    if (typeof id !== "string" || out[id]) continue
    if (id.startsWith("agnes-image-") || id.startsWith("agnes-video")) continue
    out[id] = textEntry({ name: id, context: 256000, output: 65536 })
  }
  for (const [id, spec] of Object.entries(IMAGE_MODELS)) out[id] = imageEntry(spec)
  for (const [id, spec] of Object.entries(VIDEO_MODELS)) out[id] = videoEntry(spec)
  return out
}

// ---- 凭据 -----------------------------------------------------------------
// 凭据打包：{key, base} JSON，base 区分国际版/中国站。api 登录的
// key 直接存 auth.key；oauth 粘贴登录存 refresh/access 打包串。
function packCred(cred) {
  return JSON.stringify(cred)
}
function credOf(auth) {
  const raw = auth?.key ?? auth?.refresh ?? auth?.access
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.key === "string") return parsed
  } catch {}
  return { key: String(raw), base: API_BASE }
}

// ---- 视频任务 id 编解码 ----------------------------------------------------
// 宿主拿到的任务 id 携带上游 video_id 与模型，重启后仍可查询。
function encodeVideoTask(videoId, model) {
  return `agnes-video:${encodeURIComponent(model ?? "")}:${encodeURIComponent(videoId)}`
}
function decodeVideoTask(taskId) {
  const m = /^agnes-video:([^:]*):(.+)$/.exec(String(taskId ?? ""))
  if (!m) return null
  return { model: decodeURIComponent(m[1]), videoId: decodeURIComponent(m[2]) }
}

// ---- usage 解析 -------------------------------------------------------------
// 无公开用量接口。尝试 OpenAI 兼容的 billing subscription 形状
// （公开记录称该路径可验 key 有效性）；解析不到百分比就返回空，
// 不编数字。
function parseUsage(data) {
  const windows = []
  const pools = [
    ["Token Plan", data?.token_plan ?? data?.tokenPlan],
    ["Agent Plan", data?.agent_plan ?? data?.agentPlan],
  ]
  for (const [name, pool] of pools) {
    if (!pool || typeof pool !== "object") continue
    const used = Number(pool.used_percent ?? pool.usedPercent)
    if (Number.isFinite(used)) {
      windows.push({ name, used: Math.min(100, Math.max(0, used)) })
      continue
    }
    const total = Number(pool.total ?? pool.quota ?? pool.credits_total)
    const remain = Number(pool.remaining ?? pool.balance ?? pool.credits_remaining)
    if (Number.isFinite(total) && total > 0 && Number.isFinite(remain)) {
      windows.push({ name, used: Math.min(100, Math.max(0, (1 - remain / total) * 100)) })
    }
  }
  const balance = Number(data?.balance ?? data?.balance_usd ?? data?.usd_balance)
  return { windows, balance: Number.isFinite(balance) ? balance : undefined }
}

async function fetchUsage(cred, fetchImpl) {
  const res = await fetchImpl(`${cred.base}/dashboard/billing/subscription`, {
    headers: { authorization: `Bearer ${cred.key}` },
  })
  if (res.status === 401 || res.status === 403) {
    const err = new Error("Agnes 登录已失效，请重新登录")
    err.signIn = "expired"
    throw err
  }
  if (!res.ok) return { windows: [] }
  const data = await res.json().catch(() => null)
  return parseUsage(data ?? {})
}

async function discoverModels(cred, fetchImpl) {
  const res = await fetchImpl(`${cred.base}/models`, {
    headers: { authorization: `Bearer ${cred.key}` },
  })
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  const list = Array.isArray(data?.data) ? data.data : []
  return list.map((m) => m?.id).filter(Boolean)
}

// ---- loader fetch -----------------------------------------------------------
function makeFetch({ cred, fetchImpl }) {
  return async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.url)
    const path = url.pathname
    const headers = new Headers(init?.headers)
    headers.set("authorization", `Bearer ${cred.key}`)

    // 生视频查询/下载：/v1/videos/<taskId>[/content]
    const videoMatch = /\/videos\/([^/]+)(\/content)?$/.exec(path)
    if (videoMatch && (init?.method ?? "GET") === "GET") {
      const decoded = decodeVideoTask(decodeURIComponent(videoMatch[1]))
      const videoId = decoded?.videoId ?? decodeURIComponent(videoMatch[1])
      // 公开记录的轮询地址：/agnesapi?video_id=<id>（在 /v1 之外）。
      const origin = new URL(cred.base).origin
      const res = await fetchImpl(`${origin}/agnesapi?video_id=${encodeURIComponent(videoId)}`, {
        headers,
      })
      if (videoMatch[2]) {
        // 下载：从轮询结果里取视频 URL 再拉取，不带 key。
        const data = await res.clone().json().catch(() => null)
        const videoUrl = data?.video_url ?? data?.url ?? data?.data?.video_url
        if (videoUrl) return fetchImpl(videoUrl)
      }
      return res
    }

    let body = init?.body
    const isJson = typeof body === "string"
    if (isJson && /\/(chat\/completions|images\/(generations|edits)|videos)$/.test(path)) {
      try {
        const parsed = JSON.parse(body)
        if (parsed && typeof parsed.model === "string") {
          parsed.model = imageUpstreamModel(parsed.model)
        }
        // 生图编辑：参考图与返回格式按公开记录放入 extra_body。
        if (/\/images\//.test(path) && parsed && typeof parsed === "object") {
          parsed.extra_body ??= {}
          if (parsed.image && !parsed.extra_body.image) {
            parsed.extra_body.image = parsed.image
          }
          if (parsed.response_format && !parsed.extra_body.response_format) {
            parsed.extra_body.response_format = parsed.response_format
          }
        }
        // 生视频 Flash 约束（公开记录）：720P、4-12 秒，超限钳制。
        if (/\/videos$/.test(path) && parsed?.model === "agnes-video-2.5-flash") {
          const d = Number(parsed.duration ?? parsed.seconds)
          if (Number.isFinite(d)) parsed.duration = Math.min(12, Math.max(4, d))
          if (parsed.resolution) parsed.resolution = "720p"
          if (parsed.size) parsed.size = "1280x720"
        }
        body = JSON.stringify(parsed)
      } catch {}
    }
    // multipart 生图编辑：原样透传，只换鉴权头（模型名别名在
    // multipart 里无法安全改写，宿主传 agnes-image-* 时无此问题）。
    const upstreamPath = path.replace(/^.*\/v1(?=\/)/, "").replace(/\/images\/edits$/, "/images/generations")
    const target = `${cred.base}${upstreamPath}${url.search}`
    const res = await fetchImpl(target, { ...init, headers, body })

    // 生视频创建：把上游 video_id 编进返回的任务 id。
    if (/\/videos$/.test(path) && (init?.method ?? "GET") === "POST" && res.ok) {
      const data = await res.clone().json().catch(() => null)
      const videoId = data?.video_id ?? data?.id ?? data?.data?.video_id
      if (videoId) {
        const model = data?.model ?? ""
        const out = { ...data, id: encodeVideoTask(videoId, model), video_id: videoId }
        return new Response(JSON.stringify(out), {
          status: res.status,
          headers: { "content-type": "application/json" },
        })
      }
    }
    return res
  }
}

// ---- 插件主体 ---------------------------------------------------------------
export const AgnesPlugin = async (ctx) => {
  const options = ctx?.options ?? {}
  const fetchImpl = ctx?.fetch ?? globalThis.fetch
  const cnBase = String(options.cnBaseUrl || "").trim() || API_BASE

  async function verifyKey(key, base) {
    const res = await fetchImpl(`${base}/models`, {
      headers: { authorization: `Bearer ${key}` },
    })
    if (res.status === 401 || res.status === 403) {
      return { type: "failed", error: "Agnes 拒绝了这个凭据（401/403），请确认 API Key / 会话 token 有效" }
    }
    return null
  }

  function successOf(key, base, accountId) {
    const packed = packCred({ key, base })
    return {
      type: "oauth",
      refresh: packed,
      access: packed,
      expires: Date.now() + 30 * 24 * 3600 * 1000,
      accountId,
    }
  }

  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER_ID] = {
        ...(config.provider[PROVIDER_ID] ?? {}),
        name: "Agnes AI",
        npm: "@ai-sdk/openai-compatible",
        api: API_BASE,
        models: allModels(),
      }
      config.provider[CN_PROVIDER_ID] = {
        ...(config.provider[CN_PROVIDER_ID] ?? {}),
        name: "Agnes AI 中国站",
        npm: "@ai-sdk/openai-compatible",
        api: cnBase,
        models: allModels(),
      }
    },
    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      methods: [
        {
          type: "oauth",
          label: "浏览器登录 Agnes 国际版后粘贴 API Key（推荐）",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "Agnes 平台控制台的 API Key（浏览器登录后在 API Key 页创建）",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const key = String(inputs?.key ?? "").trim()
            if (!key) return { type: "failed", error: "请粘贴 API Key" }
            const bad = await verifyKey(key, API_BASE)
            if (bad) return bad
            return successOf(key, API_BASE, "Agnes 国际版账号")
          },
        },
        {
          type: "api",
          label: "Agnes 中国站 API Key 登录（agnes-cn）",
          prompts: [
            {
              type: "password",
              key: "key",
              message: "Agnes 中国站（agnes-ai.cn）API Key",
              placeholder: "sk-…",
            },
          ],
          async authorize(inputs) {
            const key = String(inputs?.key ?? "").trim()
            if (!key) return { type: "failed", error: "请填写中国站 API Key" }
            const bad = await verifyKey(key, cnBase)
            if (bad) return bad
            return successOf(key, cnBase, "Agnes 中国站账号")
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth()
        const cred = credOf(auth)
        if (!cred) return {}
        return {
          baseURL: cred.base,
          apiKey: cred.key,
          fetch: makeFetch({ cred, fetchImpl }),
        }
      },
      async refresh(auth) {
        const cred = credOf(auth)
        if (!cred) {
          const err = new Error("没有登录凭据，请重新登录 Agnes")
          err.signIn = "expired"
          throw err
        }
        const bad = await verifyKey(cred.key, cred.base)
        if (bad) {
          const err = new Error(bad.error)
          err.signIn = "expired"
          throw err
        }
        return successOf(cred.key, cred.base, auth?.accountId ?? "Agnes 账号")
      },
      async usage(getAuth) {
        const auth = await getAuth()
        const cred = credOf(auth)
        if (!cred) return { error: "没有登录", windows: [] }
        try {
          const { windows, balance } = await fetchUsage(cred, fetchImpl)
          if (!windows.length && balance === undefined) {
            return {
              error: "Agnes 无公开用量接口，用量与余额请在平台控制台查看",
              windows: [],
            }
          }
          return {
            user: auth?.accountId ?? "Agnes 账号",
            windows,
            ...(balance !== undefined ? { plan: `余额 $${balance}` } : {}),
          }
        } catch (err) {
          return {
            error: String(err?.message ?? err),
            windows: [],
            ...(err?.signIn ? { signIn: err.signIn } : {}),
          }
        }
      },
      // Agnes 无每日签到活动，如实返回 inactive。
      async checkin() {
        return { outcome: "inactive", message: "Agnes 没有每日签到活动" }
      },
    },
    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const cred = credOf(auth)
        let discovered = []
        if (cred) {
          try {
            discovered = await discoverModels(cred, fetchImpl)
          } catch {}
        }
        const out = allModels(discovered)
        return Object.keys(out).length ? out : (provider?.models ?? {})
      },
    },
  }
}

export default AgnesPlugin

export const _internal = {
  ICON,
  TEXT_MODELS,
  IMAGE_MODELS,
  VIDEO_MODELS,
  allModels,
  imageUpstreamModel,
  encodeVideoTask,
  decodeVideoTask,
  parseUsage,
  credOf,
  packCred,
  makeFetch,
}
