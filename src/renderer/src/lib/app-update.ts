import type {
  AppUpdateProgress,
  DownloadedAppUpdate,
  UpdateState,
  UpgradeResult,
  VersionCheckResult,
  VersionItemStatus
} from '@shared/types'
import { errorText } from './ipc-error'

/** A newer app release found by a check. The sidebar button reads this. */
export interface AvailableAppUpdate {
  current: string
  latest: string
  /** Size of the release installer, when the check could read it. */
  bytes?: number
}

/**
 * Where the installer for an offered release stands.
 *
 * `downloading` and `verifying` fill the bar; `ready` means the verified setup
 * file is on disk and a click restarts into it; `preparing` and `installing`
 * are the moments between that click and the app quitting. A failed download
 * or install keeps the record with `error` set, so the icon can say why instead
 * of silently going back to idle.
 */
export type AppUpdateStage =
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'preparing'
  | 'installing'
  | 'error'

export interface AppUpdateInstall {
  version: string
  stage: AppUpdateStage
  /** 0-100. A verified installer rests at 100. */
  percent: number
  transferredBytes?: number
  totalBytes?: number
  error?: string
}

type AvailableListener = (update: AvailableAppUpdate | null) => void
type CheckListener = (result: VersionCheckResult | null) => void
type InstallListener = (install: AppUpdateInstall | null) => void
type PiCliListener = (status: VersionItemStatus | null) => void

/**
 * The manual check's answer when there is nothing to install.
 *
 * A release with an update belongs on the sidebar button — that is where it can
 * be downloaded and installed — but "you are already current" and "the check
 * failed" have no button to live on, so they are said once, in a notice the
 * reader dismisses. `null` means no notice is showing.
 *
 * A current app is not the whole answer: the check also reads the bundled Pi
 * CLI, and a newer agent has no control on that button either. Naming it here
 * is what sends the reader to the About page instead of leaving "up to date"
 * on screen while the agent is old.
 */
export type AppUpdateResultNotice =
  | {
      kind: 'current'
      current: string
      piCli?: { current: string; latest: string }
    }
  | { kind: 'error'; error: string }

type ResultNoticeListener = (notice: AppUpdateResultNotice | null) => void

let checking: Promise<VersionCheckResult> | undefined
let available: AvailableAppUpdate | null = null
const listeners = new Set<AvailableListener>()
let resultNotice: AppUpdateResultNotice | null = null
const resultNoticeListeners = new Set<ResultNoticeListener>()
// The settings dialog unmounts when it closes, so its About page cannot own the
// last check. Keep the full result here as well as the sidebar's summary: a
// version the reader just looked up survives closing/reopening Settings and
// toggling switches in between.
let lastCheck: VersionCheckResult | null = null
const checkListeners = new Set<CheckListener>()

export function lastAppUpdateCheck(): VersionCheckResult | null {
  return lastCheck
}

export function subscribeAppUpdateCheck(listener: CheckListener): () => void {
  checkListeners.add(listener)
  return () => { checkListeners.delete(listener) }
}

// The bundled CLI's reading, kept beside the app release because they are two
// different questions with two different schedules. The app release is fetched
// from GitHub and is the reader's choice; the CLI is the agent this app drives,
// so the app checks it on its own — a stale agent is a wrong answer, not a
// missing feature. A full check answers both, so it fills this slot too.
let piCliReading: VersionItemStatus | null = null
const piCliListeners = new Set<PiCliListener>()

export function piCliUpdate(): VersionItemStatus | null {
  return piCliReading
}

export function subscribePiCliUpdate(listener: PiCliListener): () => void {
  piCliListeners.add(listener)
  return () => { piCliListeners.delete(listener) }
}

/**
 * Remember a CLI reading.
 *
 * A failed check keeps the last good one: a machine that cannot reach npm right
 * now has not stopped having the version it found yesterday. The App schedules
 * this check itself, so the About page and the badge read the same slot.
 */
export function notePiCliUpdate(status: VersionItemStatus | null): void {
  if (!status) return
  if (status.error) {
    // Keep the last good version on screen, but publish the failure: the About
    // page renders `error`, and a check that never answered must not read as
    // "up to date".
    if (piCliReading?.error === status.error) return
    piCliReading = { ...(piCliReading ?? { current: status.current, hasUpdate: false }), error: status.error }
    for (const listener of piCliListeners) listener(piCliReading)
    return
  }
  if (
    piCliReading?.current === status.current &&
    piCliReading?.latest === status.latest &&
    piCliReading?.hasUpdate === status.hasUpdate
  ) return
  piCliReading = status
  for (const listener of piCliListeners) listener(piCliReading)
}

export function availableAppUpdate(): AvailableAppUpdate | null {
  return available
}

export function subscribeAvailableAppUpdate(listener: AvailableListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// The download lives in this module rather than in the sidebar, because the
// sidebar is a list that can be folded away: an icon that vanished with it
// would lose the progress of a download that is still running. The main
// process keeps the finished installer on disk, and `restoreDownloadedAppUpdate`
// puts the same state back after a restart.
let install: AppUpdateInstall | null = null
const installListeners = new Set<InstallListener>()
let progressSubscribed = false
let downloadInFlight: { version: string; promise: Promise<UpgradeResult> } | null = null
let restoreInFlight: Promise<void> | null = null
// Bumped whenever the record is dropped, so a download that was already in
// flight cannot publish a release the app no longer offers.
let installEpoch = 0

export function appUpdateInstall(): AppUpdateInstall | null {
  return install
}

export function subscribeAppUpdateInstall(listener: InstallListener): () => void {
  installListeners.add(listener)
  return () => { installListeners.delete(listener) }
}

/** Whether the stage is still moving toward a restart. */
export function isAppUpdateBusyStage(stage: AppUpdateStage | undefined): boolean {
  return (
    stage === 'downloading' ||
    stage === 'verifying' ||
    stage === 'preparing' ||
    stage === 'installing'
  )
}

/** Whether the app is on its way to quit and hand over to the installer. */
export function isAppUpdateRestarting(stage: AppUpdateStage | undefined): boolean {
  return stage === 'preparing' || stage === 'installing'
}

function publishInstall(next: AppUpdateInstall | null): void {
  if (
    install?.version === next?.version &&
    install?.stage === next?.stage &&
    install?.percent === next?.percent &&
    install?.transferredBytes === next?.transferredBytes &&
    install?.totalBytes === next?.totalBytes &&
    install?.error === next?.error
  ) return
  install = next
  for (const listener of installListeners) listener(install)
}

/** Drop the download record, e.g. the release is no longer the one offered. */
export function forgetAppUpdateDownload(): void {
  installEpoch += 1
  downloadInFlight = null
  publishInstall(null)
}

function percentOf(progress: AppUpdateProgress): number {
  return Math.min(100, Math.max(0, Math.round(progress.percent)))
}

/**
 * Fold one progress event into the record.
 *
 * The event carries the newest reading, never an increment, and only the
 * release being downloaded may move it: a stale event from an earlier attempt
 * must not repaint the bar. Stages only move forward: once the restart is
 * under way, a late download or verification event cannot take the bar back.
 */
export function noteAppUpdateProgress(progress: AppUpdateProgress): void {
  const current = install
  if (!current || current.version !== progress.version) return
  // A finished download is not "99% again", and a failed attempt keeps its
  // explanation until the reader retries: late stream events must not erase it.
  if (current.stage === 'ready' || current.stage === 'error') return
  const bytes = {
    ...(progress.transferredBytes !== undefined ? { transferredBytes: progress.transferredBytes } : {}),
    ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {})
  }
  if (progress.stage === 'installing') {
    publishInstall({ version: current.version, stage: 'installing', percent: 100, ...bytes })
    return
  }
  if (progress.stage === 'preparing') {
    if (current.stage === 'installing') return
    publishInstall({ version: current.version, stage: 'preparing', percent: 100, ...bytes })
    return
  }
  if (isAppUpdateRestarting(current.stage)) return
  if (progress.stage === 'verifying') {
    publishInstall({
      version: current.version,
      stage: 'verifying',
      percent: Math.min(100, percentOf(progress)),
      ...bytes
    })
    return
  }
  // The final 100% event follows verification; keep the verifying stage on
  // screen until the IPC call itself answers `ready`.
  if (current.stage === 'verifying' && percentOf(progress) >= 100) {
    publishInstall({ version: current.version, stage: 'verifying', percent: 100, ...bytes })
    return
  }
  const percent = percentOf(progress)
  publishInstall({
    version: current.version,
    stage: 'downloading',
    percent,
    ...bytes
  })
}

/** One subscription for the whole app; the main process sends these events per window. */
function ensureProgressSubscription(): void {
  if (progressSubscribed || typeof window === 'undefined') return
  progressSubscribed = true
  try {
    window.pi.app.onAppUpdateProgress(noteAppUpdateProgress)
  } catch {
    // A bridge without the channel (an old preload) simply keeps the ring at
    // the percentages the request itself reports.
    progressSubscribed = false
  }
}

/**
 * Fetch the installer for a release without restarting.
 *
 * This is what a background check does when automatic updates are on, and what
 * clicking the icon does when the release was found by a manual check. The
 * installer is verified in the main process; a failure leaves the record in
 * `error` so the icon can explain itself.
 */
export function startAppUpdateDownload(
  version: string,
  options: { supported: boolean; bytes?: number }
): Promise<UpgradeResult> {
  if (!options.supported) {
    return window.pi.app.openReleasePage()
  }
  if (install?.version === version && install.stage === 'ready') {
    return Promise.resolve({ success: true, version })
  }
  if (downloadInFlight?.version === version) return downloadInFlight.promise
  ensureProgressSubscription()
  const knownBytes = install?.version === version ? install.totalBytes : options.bytes
  publishInstall({
    version,
    stage: 'downloading',
    percent: 0,
    ...(knownBytes ? { totalBytes: knownBytes } : {})
  })
  const promise = (async (): Promise<UpgradeResult> => {
    const epoch = installEpoch
    try {
      const result = await window.pi.app.downloadUpdate(version)
      if (!result.success) throw new Error(result.error || 'Update failed. Please try again.')
      const bytes = install?.totalBytes ?? knownBytes
      if (epoch === installEpoch) {
        publishInstall({
          version,
          stage: 'ready',
          percent: 100,
          ...(bytes ? { transferredBytes: bytes, totalBytes: bytes } : {})
        })
      }
      return result
    } catch (error) {
      const message = errorText(error)
      if (epoch === installEpoch) publishInstall({ version, stage: 'error', percent: 0, error: message })
      return { success: false, error: message }
    }
  })()
  downloadInFlight = { version, promise }
  void promise.finally(() => {
    if (downloadInFlight?.promise === promise) downloadInFlight = null
  })
  return promise
}

/**
 * How long the app may stay alive after the installer was launched.
 *
 * A successful install ends with the app quitting, so this only elapses when the
 * restart did not happen — the usual cause is the setup asking for elevation
 * (UAC) with nobody answering it, or a shutdown that cannot finish. The record
 * goes back to `ready` when it does, because the button must never be a dead
 * spinner: the installer is still verified on disk and a second click retries.
 */
const INSTALL_WATCHDOG_MS = 20_000
let installWatchdog: ReturnType<typeof setTimeout> | undefined

function armInstallWatchdog(version: string): void {
  if (installWatchdog) clearTimeout(installWatchdog)
  installWatchdog = setTimeout(() => {
    installWatchdog = undefined
    const current = install
    if (!current || current.version !== version || !isAppUpdateRestarting(current.stage)) return
    publishInstall({
      version: current.version,
      stage: 'ready',
      percent: 100,
      ...(current.transferredBytes !== undefined ? { transferredBytes: current.transferredBytes } : {}),
      ...(current.totalBytes !== undefined ? { totalBytes: current.totalBytes } : {}),
      error: 'The installer did not take over. Retry, or open the download page.'
    })
  }, INSTALL_WATCHDOG_MS)
}

/**
 * Restart into the downloaded installer. Only a verified download can do this;
 * a click while the file is still arriving is ignored.
 */
export async function applyAppUpdate(): Promise<UpgradeResult | null> {
  const current = install
  if (!current || current.stage !== 'ready') return null
  // A ready installer restored from an earlier launch never went through
  // `startAppUpdateDownload`, so the progress listener has to be wired here as
  // well; otherwise the restart strip stays on "preparing" forever.
  ensureProgressSubscription()
  publishInstall({
    version: current.version,
    stage: 'preparing',
    percent: 100,
    ...(current.transferredBytes !== undefined ? { transferredBytes: current.transferredBytes } : {}),
    ...(current.totalBytes !== undefined ? { totalBytes: current.totalBytes } : {})
  })
  try {
    const result = await window.pi.app.installAppUpdate(current.version)
    if (!result.success) throw new Error(result.error || 'Update failed. Please try again.')
    // The app is expected to quit now. If it does not, the button comes back.
    armInstallWatchdog(current.version)
    return result
  } catch (error) {
    if (installWatchdog) clearTimeout(installWatchdog)
    installWatchdog = undefined
    // The installer is still on disk: staying ready lets the reader retry
    // after finishing whatever kept the app from restarting.
    publishInstall({
      version: current.version,
      stage: 'ready',
      percent: 100,
      ...(current.transferredBytes !== undefined ? { transferredBytes: current.transferredBytes } : {}),
      ...(current.totalBytes !== undefined ? { totalBytes: current.totalBytes } : {}),
      error: errorText(error)
    })
    return { success: false, error: errorText(error) }
  }
}

/**
 * Put back the installer a previous run downloaded.
 *
 * The main process keeps it on disk; without this read a restart would show an
 * idle icon and download the same release a second time. A download that is
 * already under way wins over the stored record.
 */
export function restoreDownloadedAppUpdate(): Promise<void> {
  if (install) return Promise.resolve()
  if (restoreInFlight) return restoreInFlight
  restoreInFlight = (async () => {
    let downloaded: DownloadedAppUpdate | null
    try {
      downloaded = await window.pi.app.downloadedUpdate()
    } catch {
      // No stored installer is normal; the check decides what to offer.
      return
    }
    // A check may have started its own download while this read was in flight.
    if (!downloaded || install) return
    publishInstall({
      version: downloaded.version,
      stage: 'ready',
      percent: 100,
      ...(downloaded.bytes
        ? { transferredBytes: downloaded.bytes, totalBytes: downloaded.bytes }
        : {})
    })
  })().finally(() => {
    restoreInFlight = null
  })
  return restoreInFlight
}

/**
 * Remember a newer app release, or clear the notice when a check says the
 * running version is current. A failed check keeps the last known release:
 * a network error must not hide an update the reader already saw.
 */
export function noteAppUpdateCheck(result: VersionCheckResult): void {
  // One check answers both questions, so the CLI slot is refreshed with it.
  notePiCliUpdate(result.piCli)
  publishAppStatus(result.app, result.piCli, result)
  // Keep the automatic-check clocks aligned with manual checks that actually
  // answered, so the 5-minute ticker does not immediately re-query what the
  // user just checked.
  if (!result.app.error) noteAppUpdateChecked()
  if (!result.piCli.error && result.piCli.latest !== undefined) notePiCliUpdateChecked()
}

/**
 * Remember an app-release reading that arrived without a CLI one.
 *
 * The automatic check asks GitHub only (`checkAppUpdate` on the bridge): the CLI
 * half of a full check spawns the bundled agent to read its version, and that
 * question has a slower schedule of its own. Everything the reading decides — the
 * sidebar button, the stored snapshot, whether a downloaded installer still
 * belongs to the release on offer — is the same either way, so it goes through
 * the same door; only the CLI slot is left alone, and the About page keeps the
 * reading it was last given.
 */
export function noteAppReleaseStatus(status: VersionItemStatus): void {
  publishAppStatus(status)
}

/**
 * Publish an app-release answer.
 *
 * `app` is the reading; `piCli` is the CLI half a full check answered beside it;
 * `whole` is that check's own pair, kept as it arrived so a subscriber comparing
 * `lastAppUpdateCheck()` by identity still sees the object the check returned.
 */
function publishAppStatus(
  app: VersionItemStatus,
  piCli?: VersionItemStatus,
  whole?: VersionCheckResult
): void {
  // A failed check must not replace the last good reading either — the About
  // page reads the same persisted result as the sidebar badge.
  if (!app.error) {
    lastCheck = whole ?? {
      app,
      // A pair is what the About page shows: the CLI half this reading carried,
      // else the slot the CLI's own schedule fills — the same reading the page's
      // CLI row draws — and only then the pair already in hand. A made-up
      // version would claim a reading no check ever took.
      piCli: piCli ?? piCliReading ?? lastCheck?.piCli ?? { current: app.current, hasUpdate: false }
    }
    for (const listener of checkListeners) listener(lastCheck)
  }
  const next = app.hasUpdate && app.latest
    ? {
        current: app.current,
        latest: app.latest,
        ...(app.installerBytes ? { bytes: app.installerBytes } : {})
      }
    : app.error
      ? available
      : null
  // A downloaded installer belongs to one release. A check that *reached the
  // network* and names another release — or says the running version is
  // current — means that file is not what a click would install. A failed check
  // knows nothing about the release, so it must not drop the record: the bytes
  // are still on disk, still verified, and the main process only prunes them
  // after a check that succeeded.
  if (
    !app.error &&
    install &&
    !isAppUpdateRestarting(install.stage) &&
    (!next || next.latest !== install.version)
  ) {
    forgetAppUpdateDownload()
  }
  if (
    available?.current === next?.current &&
    available?.latest === next?.latest &&
    available?.bytes === next?.bytes
  ) return
  available = next
  for (const listener of listeners) listener(available)
}

/**
 * Restore the reading kept from the last check that reached the network.
 *
 * The renderer holds its reading in memory, so a restart drops it. The main
 * process keeps the same reading on disk, and this puts it back before the
 * app's own check answers: a machine that is offline at startup still shows
 * the release it found yesterday.
 *
 * A stored reading names the version that was running when it was taken, so
 * it is only restored when that version is still the running one — after an
 * update the old reading must not claim a new version is waiting.
 */
export async function restorePersistedAppUpdate(): Promise<void> {
  // The schedules are seeded even when a reading is already in hand: a check that
  // answered this session did not stamp anything, and the stored stamp is still
  // the truth about the previous launch.
  await restoreUpdateCheckStamps()
  // A check that already answered is the better reading, and it is the only
  // one that names this run's Pi CLI version. Restoring over it would replace
  // a live answer with yesterday's snapshot.
  if (lastCheck) return
  let state: UpdateState | null
  try {
    state = await window.pi.app.updateState()
  } catch {
    // A missing reading is not an error: the app checks on its own.
    return
  }
  if (!state?.app) return
  const result: VersionCheckResult = {
    app: state.app,
    piCli: state.piCli ?? { current: state.app.current, hasUpdate: false }
  }
  // A failed reading never replaces a good one, so restore only what was
  // actually fetched. The check may also have answered while this read was in
  // flight, in which case its result wins.
  if (result.app.error || lastCheck) return
  // The CLI half rides along only when it was stored, and only while this run
  // has not answered for itself: the pair the check reported is a fact, the
  // fallback above is not a CLI reading at all.
  if (state.piCli && !piCliReading) notePiCliUpdate(state.piCli)
  publishAppStatus(result.app, state.piCli)
}

/**
 * Check for a release and publish the reading.
 *
 * There is no update dialog: a release with an update lands on the sidebar's
 * round button beside Settings, which already owns download, progress and
 * "restart to install". A check that answered "you are current" — or that could
 * not answer at all — has nowhere to show itself, so it raises one dismissible
 * notice instead. A failed check keeps the last good reading either way.
 */
export function checkForAppUpdates(): Promise<VersionCheckResult> {
  if (checking) return checking
  checking = (async () => {
    const result = await window.pi.app.checkUpdate()
    noteAppUpdateCheck(result)
    if (result.app.error) noteAppUpdateResult({ kind: 'error', error: result.app.error })
    else if (!result.app.hasUpdate) {
      const piCli = result.piCli.hasUpdate && result.piCli.latest
        ? { current: result.piCli.current, latest: result.piCli.latest }
        : undefined
      noteAppUpdateResult({
        kind: 'current',
        current: result.app.current,
        ...(piCli ? { piCli } : {})
      })
    } else dismissAppUpdateResult()
    return result
  })().finally(() => { checking = undefined })
  return checking
}

/** The notice currently showing, if any. */
export function appUpdateResultNotice(): AppUpdateResultNotice | null {
  return resultNotice
}

export function subscribeAppUpdateResult(listener: ResultNoticeListener): () => void {
  resultNoticeListeners.add(listener)
  return () => {
    resultNoticeListeners.delete(listener)
  }
}

export function noteAppUpdateResult(notice: AppUpdateResultNotice | null): void {
  resultNotice = notice
  for (const listener of resultNoticeListeners) listener(resultNotice)
}

export function dismissAppUpdateResult(): void {
  if (!resultNotice) return
  noteAppUpdateResult(null)
}

/* ------------------------------------------------------------------ *
 * When the automatic checks last answered
 * ------------------------------------------------------------------ */

/**
 * How long one successful app-release check covers the next one.
 *
 * This was twelve hours, shared with the launch gate, and that is what made the
 * automatic check invisible: a launch nine hours after a morning check asked
 * nothing, so a release published in between was only ever found through the
 * manual entry points. An hour is short enough that a reader who leaves the app
 * open — or reopens it after lunch — hears about a release the same day, and long
 * enough that a relaunch inside it still costs no request at all.
 *
 * The check itself is one HEAD against GitHub's `/releases/latest` redirect: no
 * API quota and no download (see `checkAppVersion`). The expensive step, fetching
 * the installer, is armed by what this finds and runs once per release.
 */
export const APP_UPDATE_RECHECK_MS = 60 * 60 * 1000

/**
 * How long one successful Pi CLI reading covers the next one.
 *
 * The CLI is the agent this app drives rather than the app itself: a check reads
 * up to two registry documents, it is checked whatever the reader chose about app
 * updates, and its version moves with `npm`. Twelve hours is the span the app
 * release used to share; asking the registry hourly for an agent that ships daily
 * would spend the check on a question nothing changed.
 */
export const PI_CLI_UPDATE_RECHECK_MS = 12 * 60 * 60 * 1000

/**
 * How often the running app asks whether a check is due.
 *
 * A tick, not the check interval. The effects that own these schedules are torn
 * down and rebuilt whenever a run starts or stops — a check never races a running
 * conversation — so a long `setInterval` restarted on every rebuild is a timer
 * that never fires. The tick costs a timer; the gate inside it decides what
 * reaches the network.
 */
export const UPDATE_CHECK_TICK_MS = 5 * 60 * 1000

/**
 * When a failed attempt lets its gate open again.
 *
 * A check that answered nothing — an offline launch, a GitHub hiccup — must not
 * close the gate for a whole recheck window. Ten minutes comes back by itself and
 * is still too slow to hammer a network that is down.
 */
export const UPDATE_CHECK_RETRY_MS = 10 * 60 * 1000

/**
 * The wall clock each automatic check last answered at.
 *
 * `App.tsx` kept these in a component ref, which starts at zero on every launch:
 * both checks — a GitHub release read and up to two registry fetches, measured
 * at **0.5–1.2 s each** on this machine — therefore ran on every start, even one
 * minutes after the last. They live here now and are seeded from the stamps the
 * main process keeps (`restoreUpdateCheckStamps`), so the schedule spans launches
 * instead of restarting with each one. A manual check (Help → Check for updates,
 * the About page) never consults them.
 */
let lastAppCheckAt = 0
let lastPiCliCheckAt = 0

/** When a failed attempt lets its gate open again; 0 means nothing is waiting. */
let appCheckRetryAt = 0
let piCliCheckRetryAt = 0

/**
 * Forget when each check last answered.
 *
 * The clocks are module state and outlive one test, and `restoreUpdateCheckStamps`
 * only ever raises them — a check that has answered is never moved backwards. A
 * suite that seeds its clock from a launch's stamps has to clear them first, or a
 * test that ran earlier keeps the newer reading.
 */
export function resetUpdateCheckClocks(): void {
  lastAppCheckAt = 0
  lastPiCliCheckAt = 0
  appCheckRetryAt = 0
  piCliCheckRetryAt = 0
}

/** When the app-release check last answered, in `Date.now()` milliseconds. */
export function appUpdateCheckedAt(): number {
  return lastAppCheckAt
}

/** When the Pi CLI check last answered. */
export function piCliUpdateCheckedAt(): number {
  return lastPiCliCheckAt
}

/** Note that the app-release check answered now. */
export function noteAppUpdateChecked(at = Date.now()): void {
  lastAppCheckAt = at
  appCheckRetryAt = 0
}

/** Note that the Pi CLI check answered now. */
export function notePiCliUpdateChecked(at = Date.now()): void {
  lastPiCliCheckAt = at
  piCliCheckRetryAt = 0
}

/**
 * Whether the app-release check is due.
 *
 * The one rule both the launch timer and the ticker ask: a reading younger than
 * `APP_UPDATE_RECHECK_MS` covers a launch, and an attempt that failed reopens the
 * gate after `UPDATE_CHECK_RETRY_MS` instead of a full window.
 */
export function appUpdateCheckDue(now = Date.now()): boolean {
  if (appCheckRetryAt && now < appCheckRetryAt) return false
  return now - lastAppCheckAt >= APP_UPDATE_RECHECK_MS
}

/** The same rule for the bundled CLI's slower schedule. */
export function piCliUpdateCheckDue(now = Date.now()): boolean {
  if (piCliCheckRetryAt && now < piCliCheckRetryAt) return false
  return now - lastPiCliCheckAt >= PI_CLI_UPDATE_RECHECK_MS
}

/** Note that an app-release attempt answered nothing: the gate opens again soon. */
export function noteAppUpdateCheckFailed(at = Date.now()): void {
  appCheckRetryAt = at + UPDATE_CHECK_RETRY_MS
}

/** Note that a CLI attempt answered nothing: its gate opens again soon too. */
export function notePiCliUpdateCheckFailed(at = Date.now()): void {
  piCliCheckRetryAt = at + UPDATE_CHECK_RETRY_MS
}

/**
 * In-flight automatic checks live at module scope so `App.tsx` effect rebuilds
 * across streaming or setting changes cannot launch overlapping network checks.
 */
let appAutoCheckInFlight: Promise<VersionItemStatus | null> | null = null
let piCliAutoCheckInFlight: Promise<VersionItemStatus | null> | null = null

/**
 * Run the automatic GitHub-only app-release check if it is due and not already
 * in flight (automatically or via a manual check).
 */
export function runAutomaticAppUpdateCheck(now = Date.now()): Promise<VersionItemStatus | null> {
  if (appAutoCheckInFlight) return appAutoCheckInFlight
  if (checking || !appUpdateCheckDue(now)) return Promise.resolve(null)
  const promise = (async (): Promise<VersionItemStatus | null> => {
    try {
      // GitHub only: a full check also spawns the bundled CLI to read its
      // version, and that question has its own, slower schedule below.
      const status = await window.pi.app.checkAppUpdate()
      noteAppReleaseStatus(status)
      if (status.error) noteAppUpdateCheckFailed()
      else noteAppUpdateChecked()
      return status
    } catch {
      // A transient failure reopens the gate in minutes, not a whole window.
      noteAppUpdateCheckFailed()
      return null
    }
  })()
  appAutoCheckInFlight = promise
  void promise.finally(() => {
    if (appAutoCheckInFlight === promise) appAutoCheckInFlight = null
  })
  return promise
}

/**
 * Run the automatic Pi CLI check (and optional background upgrade) if due and
 * not already in flight.
 */
export function runAutomaticPiCliUpdateCheck(
  options: {
    autoUpgrade?: () => boolean
    onUpgraded?: (version: string) => void
    now?: number
  } = {}
): Promise<VersionItemStatus | null> {
  if (piCliAutoCheckInFlight) return piCliAutoCheckInFlight
  if (checking || !piCliUpdateCheckDue(options.now ?? Date.now())) return Promise.resolve(null)
  const promise = (async (): Promise<VersionItemStatus | null> => {
    try {
      const status = await window.pi.app.checkPiCliUpdate()
      notePiCliUpdate(status)
      if (status.error) {
        notePiCliUpdateCheckFailed()
        return status
      }
      notePiCliUpdateChecked()
      if (!status.hasUpdate || !options.autoUpgrade?.()) return status
      const upgraded = await window.pi.app.upgradePiCli()
      if (!upgraded.success) return status
      const version = upgraded.version ?? status.latest ?? status.current
      notePiCliUpdate({ current: version, hasUpdate: false })
      options.onUpgraded?.(version)
      return status
    } catch {
      // A failed read reopens the CLI gate in a few minutes.
      notePiCliUpdateCheckFailed()
      return null
    }
  })()
  piCliAutoCheckInFlight = promise
  void promise.finally(() => {
    if (piCliAutoCheckInFlight === promise) piCliAutoCheckInFlight = null
  })
  return promise
}

/**
 * Seed the schedules from the stamps the main process kept.
 *
 * Only an answer is stamped, so a launch that follows a failed check still asks.
 * A bridge without the door (an older preload, a test's mock) leaves the
 * schedules at zero — the behaviour this replaced.
 */
export async function restoreUpdateCheckStamps(): Promise<void> {
  try {
    const stamps = await window.pi.app.updateCheckStamps?.()
    if (!stamps) return
    if (typeof stamps.app === 'number' && stamps.app > lastAppCheckAt) lastAppCheckAt = stamps.app
    if (typeof stamps.piCli === 'number' && stamps.piCli > lastPiCliCheckAt) {
      lastPiCliCheckAt = stamps.piCli
    }
  } catch {
    /* a launch that cannot read them asks, which is what it did before */
  }
}
