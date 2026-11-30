// C4 用例：权限接口失败时，菜单必须按「无权限」处理（工单 27 §E）。
//
// 做法：拦住 /real/auth/permissions 一律返回 500（模拟后端抖动），用普通账号登录，
// 观察菜单里还剩什么、是否有提示条，并截图存证。
//
// 期望（fail-closed 生效）：
//   - 不出现「系统管理」「文档管理」「智能搜索」「首页大盘」「个人中心」——这些都要权限码
//   - 只保留不依赖权限码的两项：AI智能问答、知识图谱
//   - 顶部出现「权限信息加载失败」提示条
//
// 用法（需先起前端 dev 与后端）：
//   node scripts/verify-c4-fail-closed.mjs
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)
const puppeteer = require(path.resolve('knowledge-hub-front/node_modules/puppeteer-core'))

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const BASE = 'http://localhost:5173'
const OUT = 'docs/images/visibility-baseline-20261130'

const REQUIRED_MENUS = ['AI智能问答', '知识图谱']
const FORBIDDEN_MENUS = ['系统管理', '文档管理', '智能搜索', '首页大盘', '个人中心']

mkdirSync(OUT, { recursive: true })

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--no-sandbox', '--window-size=1440,900'],
})
const page = await browser.newPage()
await page.setViewport({ width: 1440, height: 900 })

let blocked = 0
await page.setRequestInterception(true)
page.on('request', (req) => {
  if (req.url().includes('/auth/permissions')) {
    blocked += 1
    req.respond({ status: 500, contentType: 'application/json', body: '{"message":"simulated outage"}' })
    return
  }
  req.continue()
})

await page.goto(`${BASE}/login`, { waitUntil: 'networkidle2' })
await page.type('input[placeholder="用户名"]', 'user', { delay: 20 })
await page.type('input[placeholder="密码"]', '123456', { delay: 20 })
await Promise.all([
  page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => null),
  page.click('.login-btn'),
])
await new Promise((r) => setTimeout(r, 2500))

const text = await page.evaluate(() => document.body.innerText)
const alertVisible = text.includes('权限信息加载失败')

// 只看菜单 DOM：页面正文里也会出现「首页大盘」这类标题，按全文匹配会误判
const menus = await page.$$eval('.top-menu .el-menu-item', (els) =>
  els.map((e) => (e.textContent ?? '').trim()),
)
console.log(`菜单项 = ${JSON.stringify(menus)}`)

const present = REQUIRED_MENUS.filter((m) => menus.includes(m))
const leaked = FORBIDDEN_MENUS.filter((m) => menus.includes(m))

const screenshot = path.join(OUT, 'c4-permission-failed.png')
await page.screenshot({ path: screenshot })

console.log(`拦截 /auth/permissions 次数 = ${blocked}`)
console.log(`提示条出现 = ${alertVisible}`)
console.log(`应保留菜单（命中）= ${JSON.stringify(present)}`)
console.log(`泄露的菜单（应为空）= ${JSON.stringify(leaked)}`)
console.log(`截图 = ${screenshot}`)

const pass = leaked.length === 0 && alertVisible && present.length === REQUIRED_MENUS.length
console.log(pass ? '[PASS] C4 fail-closed 生效' : '[FAIL] C4 未按预期')

await browser.close()
process.exit(pass ? 0 : 1)
