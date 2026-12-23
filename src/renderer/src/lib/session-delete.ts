/**
 * The deletion of a conversation has one confirmation and one busy row.
 *
 * The sidebar owns both: its confirmation names the conversation and marks
 * that row *Deleting…* until the runtime stops. The title bar's ellipsis is
 * the same conversation menu, so its Delete row asks the sidebar to run that
 * one flow instead of opening a second dialog with no busy mark.
 */
export const REQUEST_DELETE_SESSION_EVENT = 'pi:request-delete-session'

export interface DeleteSessionRequest {
  file: string
}

export function requestDeleteSession(file: string): void {
  window.dispatchEvent(
    new CustomEvent<DeleteSessionRequest>(REQUEST_DELETE_SESSION_EVENT, { detail: { file } })
  )
}
