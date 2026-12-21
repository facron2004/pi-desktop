import { Folder, MessageSquarePlus } from 'lucide-react'
import { Sheet } from './Sheet'
import { useAppStore } from '../lib/store'

/**
 * "New chat" from anywhere: pick the project, then type.
 *
 * The closed phone API needs a `workspaceId` for a new conversation, so a
 * project is a required choice rather than a hidden default. ChatGPT, Claude
 * and Cursor all put a compose action on the home screen; here it opens this
 * one question and lands the reader in the project's own composer, which is
 * the same door a project row opens.
 */
export function NewChatSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const workspaces = useAppStore((state) => state.workspaces)
  const openSheet = useAppStore((state) => state.openSheet)
  const openProject = useAppStore((state) => state.openProject)

  if (sheet !== 'new-chat') return <></>

  return (
    <Sheet
      kind="new-chat"
      title="新对话"
      description="选择在哪个项目里开始。"
      onClose={() => openSheet(null)}
    >
      {workspaces.length > 0 ? (
        <div className="m-sheet__menu">
          {workspaces.map((workspace) => (
            <button
              key={workspace.id}
              type="button"
              className="m-sheet__menu-button"
              onClick={() => {
                openSheet(null)
                openProject(workspace.id)
              }}
            >
              <span className="m-sheet__menu-glyph" aria-hidden="true">
                {workspace.icon || <Folder size={16} />}
              </span>
              {workspace.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="m-sheet__empty">
          <MessageSquarePlus size={22} aria-hidden="true" />
          <p>还没有项目。先在电脑上的 Pi Desktop 里添加一个项目。</p>
        </div>
      )}
    </Sheet>
  )
}
