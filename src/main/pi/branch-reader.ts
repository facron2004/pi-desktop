/** Shared source for Pi extensions. Pi appends immutable entries to a parent
 * chain. Keep one projection per reader and advance only from the exact entry
 * object we consumed last time. A rewind, reload, or unrelated branch takes
 * the normal getBranch path. Never store a branch array or reuse a generated reply. */
export const BRANCH_READER = `function branchReader(create, visit) {
    let owner, leaf, key, state;
    return function read(manager, scope) {
      const head = manager?.getLeafEntry?.();
      if (head && leaf && owner === manager && key === scope) {
        if (head === leaf) return state;
        // Bound the extra walk on a fork. Most requests append 1-4 entries.
        const added = [];
        let cursor = head;
        while (cursor && cursor !== leaf && added.length < 32) {
          added.push(cursor);
          cursor = cursor.parentId ? manager.getEntry?.(cursor.parentId) : undefined;
        }
        if (cursor === leaf) {
          leaf = undefined;
          for (let i = added.length - 1; i >= 0; i--) visit(state, added[i], scope);
          leaf = head;
          return state;
        }
      }
      leaf = owner = undefined;
      const branch = manager?.getBranch?.();
      state = create();
      if (!Array.isArray(branch)) return state;
      for (const entry of branch) visit(state, entry, scope);
      if (head && head === branch.at(-1)) {
        owner = manager;
        key = scope;
        leaf = head;
      }
      return state;
    };
  }`
