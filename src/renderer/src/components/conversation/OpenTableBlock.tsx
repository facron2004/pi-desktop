import { memo, useMemo } from 'react'
import type { OpenTableTail } from '../../lib/streaming-markdown'

// The parser preserves finished row arrays across appends. Reuse their cells
// while allowing a replacement table to change any row or column alignment.
const FinishedTableRow = memo(function FinishedTableRow({
  row,
  aligns
}: {
  row: string[]
  aligns: OpenTableTail['aligns']
}) {
  return (
    <tr>
      {row.map((cell, index) => (
        <td key={index} align={aligns[index]}>{cell}</td>
      ))}
    </tr>
  )
})

export const OpenTableBlock = memo(function OpenTableBlock({ table }: { table: OpenTableTail }) {
  const body = useMemo(
    () => table.rows.map((row, index) => (
      <FinishedTableRow key={index} row={row} aligns={table.aligns} />
    )),
    [table.rows, table.aligns]
  )
  return (
    <table>
      <thead>
        <tr>
          {table.header.map((cell, index) => (
            <th key={index} align={table.aligns[index]}>{cell}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {body}
        {table.live ? (
          <tr>
            {table.live.map((cell, index) => (
              <td key={index} align={table.aligns[index]}>{cell}</td>
            ))}
          </tr>
        ) : null}
      </tbody>
    </table>
  )
})
