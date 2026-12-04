/**
 * vitest 全局引导（vite.config.ts 的 test.setupFiles 指向这里）。
 *
 * 职责只有一件：把「浏览器有、jsdom 没有」的最小面补齐，让被测代码在 Node 里
 * 能跑起来。不在这里 mock 业务依赖 —— 那样测试就变成测 mock 了。
 */
import { config } from '@vue/test-utils'
import { vi } from 'vitest'

// Element Plus 的部分组件（以及 MSW）会在模块求值阶段访问 matchMedia / ResizeObserver。
// jsdom 两者都没有，不补会在 import 阶段直接抛错，与测试内容无关。
if (!window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver
}

/**
 * 全局组件注册：被测组件若在模板里用了 el-*，挂载时需要能解析到。
 *
 * 这里刻意**不**注册全部 Element Plus —— 那会让测试变慢，且掩盖「组件到底依赖什么」。
 * 纯逻辑测试（本项目的主力）根本用不到它；需要挂载组件时，由该测试文件自己
 * 显式注册用到的组件，依赖关系才看得见。
 */
config.global.stubs = {}
