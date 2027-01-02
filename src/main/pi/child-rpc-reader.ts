/**
 * Shared source for the two standalone Pi extensions. Both consume final
 * messages, tool boundaries and agent_settled. Neither consumes tool previews
 * or the duplicate messages in turn_end and agent_end. Recognize only Pi's
 * exact leading field on the wire. Other layouts take the normal JSON path.
 */
export const childRpcReader = String.raw`
const CHILD_RECORD_LIMIT = 64 * 1024 * 1024;
const CHILD_HEADER_BYTES = '{"type":"tool_execution_update",'.length;
const CHILD_TAIL_BYTES = 32;
const unusedChildRecord = /^\{"type":"(?:tool_execution_update|turn_end|agent_end)",/;
const trailingIsError = /,"isError"\s*:\s*(true|false)\s*\}\s*$/;

function createChildRpcReader(onEvent, onOversize, projectHeader) {
  const decoder = new StringDecoder('utf8');
  const headerBytes = projectHeader ? 256 : CHILD_HEADER_BYTES;
  let bytes = 0;
  let text = '';
  let tail = '';
  // undefined decodes the line normally, null drops it, an object is a
  // projected event. Nothing is delivered until LF and the size check.
  let projected;
  let failed = false;
  return {
    write(chunk) {
      if (failed) return;
      let start = 0;
      while (start < chunk.length) {
        const lf = chunk.indexOf(10, start);
        const end = lf < 0 ? chunk.length : lf;
        const size = end - start;
        if (bytes + size > CHILD_RECORD_LIMIT) {
          text = '';
          tail = '';
          failed = true;
          onOversize();
          return;
        }
        // Inspect only a bounded prefix, even if the header straddles
        // reads. Count and scan skipped bytes for LF without decoding them.
        if (bytes < headerBytes && bytes + size >= headerBytes) {
          const header = text + chunk.toString('latin1', start, start + headerBytes - bytes);
          projected = unusedChildRecord.test(header) ? null : projectHeader?.(header);
          if (projected !== undefined && bytes) {
            const flushed = decoder.end();
            if (projected && projected.type === 'tool_execution_end') {
              tail = (text + flushed).slice(-CHILD_TAIL_BYTES);
            }
          }
        }
        if (projected === undefined) {
          if (bytes === 0 && lf >= 0) text = chunk.toString('utf8', start, end);
          else text += decoder.write(chunk.subarray(start, end));
        } else if (projected && projected.type === 'tool_execution_end' && size > 0) {
          // Retain only the final 32 ASCII bytes so trailing "isError":true/false
          // is preserved without decoding or parsing multi-megabyte tool results.
          if (size >= CHILD_TAIL_BYTES) {
            tail = chunk.toString('latin1', end - CHILD_TAIL_BYTES, end);
          } else {
            tail += chunk.toString('latin1', start, end);
            if (tail.length > CHILD_TAIL_BYTES) tail = tail.slice(-CHILD_TAIL_BYTES);
          }
        }
        bytes += size;
        if (lf < 0) return;
        const line = projected !== undefined ? '' : bytes === size ? text : text + decoder.end();
        let event = projected;
        const lineTail = tail;
        text = '';
        tail = '';
        bytes = 0;
        projected = undefined;
        start = lf + 1;
        if (event === undefined) {
          if (!line.trim()) continue;
          try { event = JSON.parse(line); } catch { continue; }
        } else if (event && event.type === 'tool_execution_end' && lineTail) {
          const flag = trailingIsError.exec(lineTail);
          if (flag) event.isError = flag[1] === 'true';
        }
        if (event && typeof event === 'object') onEvent(event);
      }
    },
    hasPartialRecord() {
      return !failed && (projected !== undefined || Boolean((text + decoder.end()).trim()));
    }
  };
}
`

// Only Swarm consumes tool activity without storing a child transcript.
// Pi emits the full result on tool_execution_end and again on both message
// boundaries. Unusual ids, escaped names and other layouts use JSON.parse.
export const swarmRpcProjection = String.raw`
function projectSwarmHeader(header) {
  if (/^\{"type":"message_(?:start|end)","message":\{"role":"toolResult",/.test(header)) return null;
  const end = /^\{"type":"tool_execution_end","toolCallId":"([\w.:|/-]+)","toolName":"[\w.:-]+","result":/.exec(header);
  if (end) return { type: 'tool_execution_end', toolCallId: end[1] };
}
`
