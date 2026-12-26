// The desktop build embeds these constructors. Standalone extension generators
// outside the desktop build can still use Pi's regular TypeBox import.
declare const __PI_TOOL_TYPES__: string
export const TOOL_TYPES = typeof __PI_TOOL_TYPES__ === 'string'
  ? __PI_TOOL_TYPES__
  : "import { Type } from 'typebox';"
