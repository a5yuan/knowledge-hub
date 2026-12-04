import { createApp } from 'vue'
import { createPinia } from 'pinia'
// Element Plus 按需引入（见 vite.config.ts 的 Components 插件）：组件由插件逐组件 import，
// 这里只需引入「全局配置」这一件 —— locale 是应用级上下文，不属于任何单个组件。
// 原先的 `app.use(ElementPlus)` 会注册全部 91 个组件，主包因此背上 1.6MB 未使用代码。
//
// 中文本地化：Element Plus 未传 locale 时回退到内置英文，组件自带文案（分页的
// "Go to" / "10/page"、日期选择器的月份与星期、弹窗按钮等）会显示英文，与全中文界面割裂。
// 日期面板的月份 / 星期取自该语言包本身（el.datepicker.month*、el.datepicker.weeks.*），
// 不依赖 dayjs locale，故无需额外引入 dayjs 语言文件。
import { provideGlobalConfig } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import 'element-plus/dist/index.css'
// Element Plus 官方暗色主题：只提供变量覆盖（选择器为 html.dark），不重写组件样式。
// 必须排在 dist/index.css 之后，否则亮色变量会把暗色值盖回去。
import 'element-plus/theme-chalk/dark/css-vars.css'
// 图标仍全量引入：MainLayout / admin/Layout / documents/Index 把图标名当**字符串**存进
// 菜单表（icon: 'Odometer'），再经 <component :is="item.icon" /> 按名解析。
// 字符串动态解析依赖全局注册，按需引入插件看不到这些名字，无法自动收集。
// 实测这 19 个图标（294 个中的 19 个）在产物里占 230KB —— 想要这块收益必须先把
// 「图标名字符串」改成「图标组件引用」，那要改 .vue 文件，本工单的约束不允许。
import * as ElementPlusIconsVue from '@element-plus/icons-vue'

import App from './App.vue'
import router from './router'
import { permission } from './directives/permission'
import { initSession } from './api/session'
import { initTheme } from './composables/useTheme'
import './styles/tokens.css'
import './styles/index.css'
// 暗色补丁层：必须排在 index.css 之后，才能覆盖其中同特异度的规则
import './styles/dark.css'

const app = createApp(App)

for (const [key, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, component)
}

app.use(createPinia())
// 等价于 app.use(ElementPlus, { locale: zhCn }) 里 locale 那部分：
// 在 app 级注入全局配置上下文，所有按需引入的组件都从 context 读 locale。
provideGlobalConfig({ locale: zhCn }, app, true)
app.directive('permission', permission)

async function bootstrap(): Promise<void> {
  // 主题闸最先落地：index.html 的内联脚本已按存储/系统偏好预置过一次（防闪白），
  // 这里再跑一遍是为了挂上「系统偏好变化」监听并校正 DOM 标记。
  initTheme()

  // 版本闸最先落地（工单 01）：kh_session_v 不匹配时清理历史遗留单 token，先于一切会话读取
  initSession()

  // Mock 门（spec §3.1）：开发默认开启；生产构建默认关闭，VITE_ENABLE_MOCK=true 可显式开启（preview 演示），
  // VITE_ENABLE_MOCK=false 始终关闭（联调真实后端）
  const mockEnabled =
    import.meta.env.VITE_ENABLE_MOCK !== 'false' &&
    (import.meta.env.DEV || import.meta.env.VITE_ENABLE_MOCK === 'true')

  if (mockEnabled) {
    const { worker } = await import('./mocks/browser')
    await worker.start({
      onUnhandledRequest(request, print) {
        const { pathname } = new URL(request.url)
        // /real 与 /storage 走 Vite 代理直连后端/对象存储，MSW 静默放行
        if (pathname.startsWith('/real') || pathname.startsWith('/storage')) return
        // /api 是 Mock 命名空间：漏 handler 才告警；其余请求维持原 bypass 语义
        if (pathname.startsWith('/api')) print.warning()
      },
    })
  }

  // worker 必须先于 router 就绪，否则首次路由守卫的 /auth/me 会绕过 mock 直打 dev server
  app.use(router)
  app.mount('#app')
}

void bootstrap()
