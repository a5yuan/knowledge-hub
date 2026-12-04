<script setup lang="ts">
import { reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { User, Lock } from '@element-plus/icons-vue'
import { useUserStore } from '@/stores/user'

const router = useRouter()
const route = useRoute()
const userStore = useUserStore()

const formRef = ref<FormInstance>()
const loading = ref(false)
const form = reactive({ username: '', password: '' })

const rules: FormRules = {
  username: [{ required: true, message: '请输入用户名', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
}

async function handleLogin(): Promise<void> {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  loading.value = true
  try {
    await userStore.login(form.username, form.password)
    ElMessage.success('登录成功')
    // redirect 仅接受站内路径，防开放重定向
    const redirect =
      typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
        ? route.query.redirect
        : '/dashboard'
    await router.push(redirect)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '登录失败，请稍后重试')
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-card">
      <div class="login-head">
        <el-icon class="login-logo" :size="34" aria-hidden="true"><Collection /></el-icon>
        <h1 class="login-title">企业智能知识库系统</h1>
        <p class="login-subtitle">知识汇聚 · 智慧共享</p>
      </div>

      <!-- 登录表单的 el-form-item 只有 prop、没有 label（设计上靠 placeholder 提示），
           Element Plus 因此渲染不出 <label for>，输入框在读屏器里是「无名编辑框」。
           这里补 aria-label；placeholder 只做视觉提示，不能当名字用。 -->
      <el-form ref="formRef" :model="form" :rules="rules" size="large" aria-label="登录表单"
        @submit.prevent="handleLogin">
        <el-form-item prop="username">
          <el-input v-model="form.username" aria-label="用户名" placeholder="用户名" :prefix-icon="User"
            autocomplete="username" />
        </el-form-item>
        <el-form-item prop="password">
          <el-input
            v-model="form.password"
            aria-label="密码"
            type="password"
            placeholder="密码"
            :prefix-icon="Lock"
            show-password
            autocomplete="current-password"
            @keyup.enter="handleLogin"
          />
        </el-form-item>
        <el-form-item>
          <el-button class="login-btn" type="primary" native-type="submit" :loading="loading">
            登 录
          </el-button>
        </el-form-item>
      </el-form>

      <p class="login-tip">演示账号：admin / 123456（管理员） · li / 123456（成员）</p>
    </div>
  </div>
</template>

<style scoped>
.login-page {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(
    135deg,
    var(--el-color-primary-light-9) 0%,
    var(--kh-bg-page) 55%,
    var(--el-color-primary-light-9) 100%
  );
}

.login-card {
  width: 400px;
  padding: 40px 36px 28px;
  background: var(--kh-bg-card);
  border-radius: 8px;
  box-shadow: 0 8px 32px rgb(26 102 255 / 10%);
}

.login-head {
  text-align: center;
  margin-bottom: 28px;
}

.login-logo {
  color: var(--el-color-primary);
  margin-bottom: 8px;
}

.login-title {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.login-subtitle {
  margin: 6px 0 0;
  font-size: 13px;
  color: var(--kh-text-secondary);
}

.login-btn {
  width: 100%;
}

.login-tip {
  margin: 4px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--kh-text-placeholder);
}
</style>
