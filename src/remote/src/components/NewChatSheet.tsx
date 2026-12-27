import { Check, Folder, MessageSquarePlus } from 'lucide-react'
import { Sheet } from './Sheet'
import { composeTarget } from '../lib/drawer'
import { HOME_ROUTE } from '../lib/route'
import { useAppStore } from '../lib/store'

/**
 * Which project the home composer starts in.
 *
 * The closed phone API needs a `workspaceId` to create a conversation, so a
 * project is a required choice rather than a hidden default. That choice now
 * belongs to the composer on the home screen: picking a row here remembers the
 * project and returns to the box, instead of sending the reader through a
 * project page on the way — the phone opens on the composer, and the reader
 * should still be there when the choice is made.
 */
export function NewChatSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const workspaces = useAppStore((state) => state.workspaces)
  const composeWorkspaceId = useAppStore((state) => state.composeWorkspaceId)
  const openSheet = useAppStore((state) => state.openSheet)
  const navigate = useAppStore((state) => state.navigate)
  const setComposeWorkspace = useAppStore((state) => state.setComposeWorkspace)

  if (sheet !== 'new-chat') return <></>

  const activeId = composeTarget(workspaces, composeWorkspaceId)?.id

  return (
    <Sheet
      kind="new-chat"
      title="在哪里开始"
      description="选择在哪个项目里开始，回到首页输入第一句。"
      onClose={() => openSheet(null)}
    >
      {workspaces.length > 0 ? (
        <div className="m-sheet__menu">
          {workspaces.map((workspace) => {
            const selected = workspace.id === activeId
            return (
              <button
                key={workspace.id}
                type="button"
                className="m-sheet__menu-button"
                data-compose-workspace={workspace.id}
                aria-current={selected ? 'true' : undefined}
                onClick={() => {
                  setComposeWorkspace(workspace.id)
                  navigate(HOME_ROUTE)
                  openSheet(null)
                }}
              >
                <span
                  className="m-sheet__menu-glyph"
                  data-icon-color={workspace.iconColor}
                  aria-hidden="true"
                >
                  {workspace.icon || <Folder size={16} />}
                </span>
                <span className="m-sheet__menu-label">{workspace.name}</span>
                {selected ? (
                  <span className="m-sheet__menu-check">
                    <Check size={14} aria-hidden="true" />
                    当前
                  </span>
                ) : null}
              </button>
            )
          })}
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
