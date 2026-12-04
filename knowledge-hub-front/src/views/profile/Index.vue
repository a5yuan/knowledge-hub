<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { changePassword, updateProfile } from '@/api/auth'
import { fetchMyStats } from '@/api/stats'
import { useUserStore } from '@/stores/user'
import type { MyStats } from '@/types/api'

/**
 * 个人中心（工单 12 / 工单 05 收口 / 20 号工单撤销降级）：
 * 昵称可编辑（用户名/部门/角色只读），保存走 PATCH /auth/profile 后同步 store → 顶栏即时更新；
 * 修改密码与资料更新钉在 Mock 通道（后端无对应接口）；
 * 统计：20 号工单起真实模式也走 GET /stats/mine（口径=本人未归档文档，与「我的文档」分区一致），
 * 原先「用列表 total 凑文档数、隐藏存储占用」的补偿逻辑已删除。
 */
const userStore = useUserStore()

// ---------- 基本资料 ----------
const displayName = ref('')
/**
 * 18 号工单：部门名直接取 AuthUser.department_name（后端联 kh_department 得出），
 * 撤销工单 05 的「恒显示 —」降级。不再依赖 fetchDepartments 下拉 —— 少一次列表往返，
 * 且部门改名后这里显示的是后端当前值，不会因下拉缓存而滞后。
 * 无部门（department_id 为 null）时后端返回 null，此处回落 '—'。
 */
const departmentName = computed(() => userStore.user?.departmentName ?? '—')

const dirty = computed(() => displayName.value.trim() !== (userStore.user?.displayName ?? ''))

async function saveProfile(): Promise<void> {
  const name = displayName.value.trim()
  if (!name) {
    ElMessage.warning('昵称不能为空')
    return
  }
  try {
    const updated = await updateProfile(name)
    userStore.setUser(updated)
    ElMessage.success('昵称已更新')
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '保存失败')
  }
}

// ---------- 我的上传统计 ----------
const stats = ref<MyStats | null>(null)

function formatSize(bytes?: number): string {
  if (bytes == null) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

// ---------- 修改密码 ----------
const pwdForm = reactive({ oldPassword: '', newPassword: '', confirm: '' })

async function submitPassword(): Promise<void> {
  if (!pwdForm.oldPassword || !pwdForm.newPassword) {
    ElMessage.warning('请填写旧密码与新密码')
    return
  }
  if (pwdForm.newPassword.length < 6) {
    ElMessage.warning('新密码至少 6 位')
    return
  }
  if (pwdForm.newPassword !== pwdForm.confirm) {
    ElMessage.warning('两次输入的新密码不一致')
    return
  }
  try {
    await changePassword(pwdForm.oldPassword, pwdForm.newPassword)
    ElMessage.success('密码已修改，下次登录请使用新密码')
    pwdForm.oldPassword = ''
    pwdForm.newPassword = ''
    pwdForm.confirm = ''
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '修改失败')
  }
}

onMounted(async () => {
  displayName.value = userStore.user?.displayName ?? ''
  try {
    stats.value = await loadMyStats()
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : '数据加载失败')
  }
})

/** 20 号工单：真实通道也走 GET /stats/mine，不再用列表 total 凑数 */
async function loadMyStats(): Promise<MyStats> {
  return fetchMyStats()
}
</script>

<template>
  <div class="page profile-page">
    <h2 class="page-title">个人中心</h2>

    <!-- 响应式栅格：≤991px 两栏堆成单栏（el-col 的 xs/sm 断点），桌面仍按 14/10 分栏 -->
    <el-row :gutter="16">
      <el-col :xs="24" :sm="24" :md="14" :span="14">
        <el-card shadow="never">
          <template #header>基本资料</template>
          <el-form label-width="80px" class="profile-form">
            <el-form-item label="用户名">
              <span class="readonly-value">{{ userStore.user?.username }}</span>
            </el-form-item>
            <el-form-item label="昵称">
              <el-input v-model="displayName" maxlength="20" show-word-limit class="nick-input" />
            </el-form-item>
            <el-form-item label="部门">
              <span class="readonly-value">{{ departmentName }}</span>
            </el-form-item>
            <el-form-item label="角色">
              <el-tag size="small" :type="userStore.isAdmin ? 'danger' : 'info'">{{ userStore.roleLabel }}</el-tag>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" :disabled="!dirty" @click="saveProfile">保存修改</el-button>
            </el-form-item>
          </el-form>
        </el-card>
      </el-col>
      <el-col :xs="24" :sm="24" :md="10" :span="10">
        <el-card shadow="never">
          <template #header>我的上传统计</template>
          <div class="stat-grid">
            <div class="stat-item">
              <div class="stat-value">{{ stats?.docCount ?? '—' }}</div>
              <div class="stat-label">文档数</div>
            </div>
            <div class="stat-item">
              <div class="stat-value">{{ stats ? formatSize(stats.totalSize) : '—' }}</div>
              <div class="stat-label">存储占用</div>
            </div>
          </div>
          <p class="stat-note">口径与「我的文档」列表一致（不含已归档）</p>
        </el-card>
      </el-col>
    </el-row>

    <el-card shadow="never" class="pwd-card">
      <template #header>修改密码</template>
      <el-form label-width="100px" class="pwd-form">
        <el-form-item label="旧密码">
          <el-input v-model="pwdForm.oldPassword" type="password" show-password class="pwd-input" />
        </el-form-item>
        <el-form-item label="新密码">
          <el-input v-model="pwdForm.newPassword" type="password" show-password placeholder="至少 6 位"
            class="pwd-input" />
        </el-form-item>
        <el-form-item label="确认新密码">
          <el-input v-model="pwdForm.confirm" type="password" show-password class="pwd-input" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="submitPassword">修改密码</el-button>
        </el-form-item>
      </el-form>
    </el-card>
  </div>
</template>

<style scoped>
.profile-form,
.pwd-form {
  max-width: 460px;
}

.nick-input,
.pwd-input {
  max-width: 280px;
}

.readonly-value {
  color: var(--kh-text-regular);
}

.stat-grid {
  display: flex;
  gap: 48px;
  padding: 8px 0;
}

.stat-value {
  font-size: 26px;
  font-weight: 600;
  color: var(--kh-text-primary);
}

.stat-label {
  margin-top: 4px;
  font-size: 13px;
  color: var(--kh-text-secondary);
}

.stat-note {
  margin: 12px 0 0;
  font-size: 12px;
  color: var(--kh-text-disabled);
}

.pwd-card {
  margin-top: 16px;
}

/* 栅格堆叠后，统计项之间的 48px 间距在 375 宽下会把数字挤出卡片 */
@media (max-width: 768px) {
  .stat-grid {
    gap: 24px;
  }

  .stat-value {
    font-size: 22px;
  }

  .profile-form,
  .pwd-form {
    max-width: none;
  }
}
</style>
