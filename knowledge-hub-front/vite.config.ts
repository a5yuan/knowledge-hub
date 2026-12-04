import { fileURLToPath, URL } from 'node:url'
import type { ProxyOptions } from 'vite'
// 用 vitest/config 的 defineConfig 而非 vite 的：同一份配置里多出 `test` 段，
// vite 的 defineConfig 不认这个键（TS2769）。vitest 的版本是它的超集，Vite 侧行为不变。
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import Components from 'unplugin-vue-components/vite'
import { ElementPlusResolver } from 'unplugin-vue-components/resolvers'

// 双通道代理（工单 01 / spec §3.1）：/api 是 Mock 保留地，永不配置代理。
// server 与 preview 必须成对配置 —— 构建产物经 preview 或 nginx 部署时不存在 server.proxy，
// 漏配 preview.proxy 则构建产物下所有真实请求落到 SPA fallback（spec §3.2 硬约束 4）。
const realProxy: Record<string, ProxyOptions> = {
  // NestJS（3000）：/real 前缀在代理层剥掉；复数→单数等路径重写知识留在 src/api/endpoint.ts 的 REAL_ROOT 常量内
  '/real': {
    target: 'http://127.0.0.1:3000',
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/real/, ''),
  },
  // RustFS 对象存储（9000）：前端把 source_file_url 归一为 /storage/<bucket>/<key>，
  // 代理剥掉 /storage 前缀转发到 RustFS 同路径
  '/storage': {
    target: 'http://127.0.0.1:9000',
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/storage/, ''),
  },
}

// 后端地址用 127.0.0.1 而非 localhost（Windows 上 Node 可能优先解析 ::1）
// https://vite.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    // Element Plus 按需引入：模板里的 el-* 由本插件逐组件解析并 import，
    // 取代 main.ts 里 `app.use(ElementPlus)` 的全量注册（原先把 91 个组件全打进主包）。
    //
    // importStyle: false —— 样式仍由 main.ts 的 `element-plus/dist/index.css` 全量提供。
    // 这是刻意选择：另一路改动正在重做主题（硬编码色值 + 暗色主题），
    // 若同时把样式切成逐组件 css，暗色主题的覆盖面会跟着变，两边冲突难定位。
    // JS 按需已经拿到全部体积收益，样式维持原样是零风险的那一半。
    Components({
      resolvers: [ElementPlusResolver({ importStyle: false })],
      // element-plus/global 已在 tsconfig.app.json 的 types 里声明了全部 el-* 全局组件，
      // vue-tsc 不依赖本插件生成的 d.ts；关掉以免在仓库里多一个生成文件。
      dts: false,
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    proxy: realProxy,
  },
  preview: {
    proxy: realProxy,
  },
  build: {
    rollupOptions: {
      output: {
        /**
         * 第三方库按缓存边界切分 —— 只切「确定会被整体用到」的运行时。
         *
         * ⚠️ 这里有一个反直觉的坑，实测数据在下面：给 element-plus 挂 manualChunks
         * 会让产物**变大** 335KB，因为它把按需引入的摇树结果又强行捆成一整块。
         *
         * 现象：element-plus 单独成 chunk 时 1092KB / 91 个组件全在（含 el-calendar、
         * el-carousel、el-tour、el-transfer、el-cascader、el-splitter、el-watermark 这些
         * 一处都没用到的）。去掉 manualChunks 后同一个入口只剩 544KB / 50 个组件，
         * 全量 JS 2191KB → 2532KB 的差距就是这么来的。
         *
         * 原因：manualChunks 的返回值为某个模块指定 chunk 时，Rollup 需要先把这个
         * 模块**完整**纳入，模块间的副作用分析退化为「整块保留」；跨 chunk 的未使用
         * 导出不再参与摇树。element-plus 的组件之间共享 hooks/props 模块，一旦被打包成
         * 独立 chunk，Rollup 就不再按「哪些导出真的被用到」裁剪。
         *
         * 结论：element-plus 交给 Vite 按动态 import 边界自动切，不要手工指定。
         * 这里只保留 vue 运行时 —— 它体量小、必然被全部用到，手工切分不会伤到摇树。
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          if (id.includes('/@vue/') || id.includes('/vue-router/') || id.includes('/pinia/')) return 'vue-vendor'
          return undefined
        },
      },
    },
  },
  // 单元测试（vitest）：与 Vite 同生态，复用同一份 resolve.alias 与 plugins，
  // 无需为测试单独维护一份模块解析配置。
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/api/**/*.ts', 'src/stores/**/*.ts', 'src/components/markdown/render.ts'],
    },
  },
})
