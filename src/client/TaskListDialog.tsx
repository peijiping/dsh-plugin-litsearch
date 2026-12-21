/**
 * 「搜索任务列表」弹窗：列出全部任务，可打开、重命名、保留、删除。
 *
 * 打开任务时用 `activateTask` 告诉 Host「进入该任务」，之后的模型检索默认
 * 落在这里；删除后同时清理本地 tab / 标题 / 待打开缓存。
 */

import { useState, type ReactElement } from 'react'

import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'

import type { TaskSummary } from '../search/types'
import { tpl, type Translate } from './locales'
import { statusStyle } from './styles'
import { TaskListPanel } from './TaskListPanel'

import { SubmissionDialog } from './SubmissionDialog'

interface Props {
  t: Translate
  open: boolean
  onClose: () => void
  /** 当前正在看的那个任务，列表里给一个「当前」标记。 */
  currentTaskId?: string | null
  onOpenTask: (id: string, title: string) => void
  /** 进入「新建检索任务」界面；不传时不显示新建按钮。 */
  onCreateNew?: () => void
  /**
   * 删除的正是当前查看的任务时回调：fallback 为列表里紧邻的上一个任务
   * （删的是第一条时取相邻的下一条），没有其它任务时为 null。
   */
  onCurrentRemoved?: (fallback: TaskSummary | null) => void
}

export function TaskListDialog({
  t,
  open,
  onClose,
  currentTaskId,
  onOpenTask,
  onCreateNew,
  onCurrentRemoved,
}: Props): ReactElement | null {
  const [showArchive, setShowArchive] = useState(false)

  if (open && showArchive) return <SubmissionDialog t={t} onClose={() => setShowArchive(false)} />

  return (
    <Modal className="ls-root ls-modal ls-task-list-modal"
      open={open}
      onClose={onClose}
      title={t('taskList.title')}
      description={t('taskList.desc')}
      contentClassName="ls-root"
    >
      <TaskListPanel
        t={t}
        active={open}
        {...(currentTaskId === undefined ? {} : { currentTaskId })}
        onOpenTask={(id, title) => {
          onOpenTask(id, title)
          onClose()
        }}
        {...(onCurrentRemoved === undefined ? {} : { onCurrentRemoved })}
        renderFooter={(count) => (
          <div className="ls-dialog-footer" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={statusStyle}>{tpl(t('taskList.count'), { n: count })}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {onCreateNew !== undefined && (
                <Button className="ls-btn ls-btn-primary ls-btn-compact"
                  variant="primary"
                  size="sm"
                  type="button"
                  onClick={() => {
                    onClose()
                    onCreateNew()
                  }}
                >
                  {t('taskList.newTask')}
                </Button>
              )}
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={() => setShowArchive(true)}>
                {t('submission.library')}
              </Button>
              <Button className="ls-btn ls-btn-ghost ls-btn-compact" variant="outline" size="sm" type="button" onClick={onClose}>
                {t('taskList.close')}
              </Button>
            </div>
          </div>
        )}
      />
    </Modal>
  )
}
