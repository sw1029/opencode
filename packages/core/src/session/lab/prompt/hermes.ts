import { SystemPart } from "@opencode/ai/effect"
import type { Instructions } from "../../../instructions/index.js"
import type { SessionLabPolicy } from "../../lab-policy.js"

// NousResearch/hermes-agent@82c2ae7, agent/system_prompt.py::build_system_prompt_parts.
// OpenCode supplies the permission-filtered sources and owns their update history.
const create: SessionLabPolicy.PromptFactory = (original) => ({
  combine: original.combine,
  compose(input) {
    if (input.kind !== "primary") return original.compose(input)

    // Model-specific hooks can replace the first part. Keep the tool-aware base separate.
    const system = original.compose({ ...input, initial: [] })
    const sources = input.initial.map((entry) => ({ entry, tier: tier(entry.key) }))
    const ordered = sources.filter((source) => source.tier >= 0).sort((a, b) => a.tier - b.tier)
    const groups: { tier: number; entries: Instructions.Rendered[] }[] = []
    let index = 0
    for (const item of sources) {
      // Only move known sources. A new instruction provider keeps its original position.
      const source = item.tier < 0 ? item : ordered[index++]
      const last = groups.at(-1)
      if (last?.tier === source.tier) {
        last.entries.push(source.entry)
        continue
      }
      groups.push({ tier: source.tier, entries: [source.entry] })
    }
    for (const group of groups) {
      const text = group.entries
        .map((entry) => entry.text.trim())
        .filter(Boolean)
        .join("\n\n")
      if (text) system.push(SystemPart.make(text, { metadata: { experimental: { instructions: group.entries } } }))
    }
    return system
  },
})

export default create

function tier(key: string) {
  switch (key) {
    case "core/codemode":
    case "core/codemode-agents":
    case "core/mcp-guidance":
      return 0 // stable
    case "core/instructions":
    case "core/cwd-instructions":
    case "core/reference-guidance":
    case "core/agent":
      return 1 // context
    case "core/skill-guidance":
    case "core/machines/v2":
    case "core/date":
    case "core/environment":
    case "core/temp-dir":
      return 2 // volatile
    default:
      return key.startsWith("api/") ? 1 : -1
  }
}
