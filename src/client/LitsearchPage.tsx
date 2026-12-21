/**
 * 右侧栏「文献检索」主页：统一新建检索方案页 + 下方的历史任务列表 + 待打开任务。
 *
 * 所有新建任务都先经过可编辑的 SearchPlan（AI 生成或手工 / 粘贴检索式），
 * 由用户显式选择「仅保存草稿」（0 次检索请求）或「保存并开始检索」。
 */

import type { ReactElement } from 'react'

import { rememberTaskTitle, removePendingTask, usePendingTasks } from './autoOpen'
import { useHealth } from './health'
import type { Translate } from './locales'
import { NewTaskPlanPage } from './NewTaskPlanPage'
import { NoticeBar } from './NoticeBar'
import { TaskListPanel } from './TaskListPanel'
import { notifyTaskListChanged } from './taskListStore'
import { panelStyle, toastStackStyle, toastStyle, linkButtonStyle } from './styles'
import { tpl } from './locales'

interface Props {
  t: Translate
  onOpenTask(id: string, title: string): void
}

export function LitsearchPage({ t, onOpenTask }: Props): ReactElement {
  const health = useHealth()
  const pending = usePendingTasks()

  const openPending = (): void => {
    for (const task of pending) {
      rememberTaskTitle(task.id, task.title)
      onOpenTask(task.id, task.title)
      removePendingTask(task.id)
    }
  }

  const openTask = (id: string, title: string): void => {
    rememberTaskTitle(id, title)
    notifyTaskListChanged()
    onOpenTask(id, title)
  }

  return (
    <div
      className="ls-root ls-search-home ls-plan-home"
      style={{ ...panelStyle, position: 'relative', height: '100%', boxSizing: 'border-box' }}
    >
      <NoticeBar t={t} />
      <NewTaskPlanPage
        t={t}
        {...(health === null
          ? {}
          : {
              defaultSources: health.settings.defaultSources,
              defaultLimit: health.settings.taskMaxPapers,
            })}
        onOpenTask={openTask}
        history={<TaskListPanel t={t} active showHeading onOpenTask={openTask} />}
      />

      {pending.length > 0 && (
        <div style={toastStackStyle}>
          <div style={bannerStyle}>
            <span style={{ minWidth: 0 }}>{tpl(t('pending.title'), { n: pending.length })}</span>
            <button type="button" style={bannerButtonStyle} onClick={openPending}>
              {t('pending.open')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

const bannerStyle = {
  ...toastStyle,
  pointerEvents: 'auto',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
} as const
const bannerButtonStyle = {
  ...linkButtonStyle,
  textDecoration: 'underline',
  textUnderlineOffset: 2,
  flexShrink: 0,
} as const
