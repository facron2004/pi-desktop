import type {
  StorageAreaId,
  StorageAreaReport,
  StorageCleanupId,
  StorageReport
} from '@shared/types'

/**
 * The storage page's one registry of areas.
 *
 * A row's title, its sentence, its cleanup (when it has one) and the copy the
 * cleanup dialog asks with used to be three parallel tables in the page, so an
 * area and its cleanup could drift apart. They live here now, in the order each
 * group draws them, and the summary arithmetic sits beside them because it
 * reads the same report.
 */
export interface StorageAreaSpec {
  id: StorageAreaId
  label: string
  description: string
  cleanup?: { id: StorageCleanupId; body: string }
}

/** What must be kept; the page measures it and offers no action. */
export const USER_AREA_SPECS: readonly StorageAreaSpec[] = [
  {
    id: 'conversations',
    label: 'Conversation files',
    description: 'Session files in every Pi session folder.'
  },
  {
    id: 'sideChats',
    label: 'Side chats',
    description: 'Side chats live beside their main conversation.'
  },
  {
    id: 'chats',
    label: 'Chats without a project',
    description: 'The working folder for chats that have no project.'
  },
  {
    id: 'memories',
    label: 'Memories',
    description: 'Learned memories and their per-session notes.'
  },
  {
    id: 'state',
    label: 'Settings and state',
    description: 'Settings, hooks, scheduled tasks and other small state files.'
  }
]

/** What can be removed and rebuilt; each row owns its cleanup. */
export const REBUILDABLE_AREA_SPECS: readonly StorageAreaSpec[] = [
  {
    id: 'indexes',
    label: 'Caches and indexes',
    description: 'Search and usage sidecars; they rebuild as you use the app.',
    cleanup: { id: 'indexes', body: 'Caches and indexes are rebuilt as you use the app.' }
  },
  {
    id: 'updates',
    label: 'Downloaded updates',
    description: 'Installers downloaded by the update check.',
    cleanup: { id: 'updates', body: 'The next update check downloads the installer again.' }
  },
  {
    id: 'cli',
    label: 'Installed Pi CLIs',
    description: 'Full copies of the Pi CLI; only the active version is used.',
    cleanup: { id: 'cli', body: 'The active Pi CLI stays; older copies are removed.' }
  },
  {
    id: 'logs',
    label: 'Logs',
    description: 'Diagnostic logs written by the app.',
    cleanup: { id: 'logs', body: 'Logs are diagnostic text; the app writes new ones when needed.' }
  }
]

export function storageAreaSpec(id: StorageAreaId): StorageAreaSpec | undefined {
  return [...USER_AREA_SPECS, ...REBUILDABLE_AREA_SPECS].find((spec) => spec.id === id)
}

export interface StorageSummary {
  totalBytes: number
  totalFiles: number
  /** Whole percentages for the labels. */
  userShare: number
  rebuildShare: number
  /** Exact shares for the painted segments, so a small area is not rounded to nothing. */
  userWidth: number
  rebuildWidth: number
}

/**
 * The three readings above the bar.
 *
 * The widths are the exact byte ratios, not the rounded label percentages: a
 * 0.4% area that rounds to 0 would otherwise paint nothing while its reading
 * prints a size. The labels keep whole numbers because a headline is read, not
 * measured.
 */
export function storageSummary(report: StorageReport): StorageSummary {
  const totalBytes = report.totalBytes
  const totalFiles = report.areas.reduce((sum, area) => sum + area.files, 0)
  const userWidth = totalBytes > 0 ? (report.userBytes / totalBytes) * 100 : 0
  const rebuildWidth = totalBytes > 0 ? (report.rebuildableBytes / totalBytes) * 100 : 0
  let userShare = Math.round(userWidth)
  let rebuildShare = Math.round(rebuildWidth)
  // Two exact shares that sum to 100 can both round up (50.5 / 49.5 -> 51 / 50),
  // so the printed pair would read 101%. Give the drifted point back to the
  // share that rounded further from its exact value; the widths stay exact.
  if (totalBytes > 0 && userShare + rebuildShare !== 100) {
    const drift = userShare + rebuildShare - 100
    if (Math.abs(userWidth - userShare) >= Math.abs(rebuildWidth - rebuildShare)) {
      userShare -= drift
    } else {
      rebuildShare -= drift
    }
  }
  return { totalBytes, totalFiles, userShare, rebuildShare, userWidth, rebuildWidth }
}

/**
 * Where an area lives, as one line.
 *
 * A multi-path area (`Caches and indexes`, `Settings and state`) is not one
 * folder, so printing the first path as the row's location would read as the
 * whole area. The line names the first and counts the rest; the title carries
 * every path.
 */
export function areaLocation(area: StorageAreaReport): { text: string; title: string } | null {
  if (area.paths.length === 0) return null
  return {
    text: area.paths[0],
    title: area.paths.join('\n')
  }
}

/** A file count with its unit, so a row never reads as a bare number. */
export function fileCountLabel(
  files: number,
  t: (text: string) => string
): string {
  return files === 1 ? t('1 file') : t('{count} files').replace('{count}', String(files))
}
