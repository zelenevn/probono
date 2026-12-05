function labelPattern(label: string): RegExp {
  return new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} +(.*)$`)
}

export function fieldOf(output: string, label: string): string {
  const pattern = labelPattern(label)
  const lines = output.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = pattern.exec(lines[index] ?? '')
    if (match?.[1] !== undefined) return match[1].trim()
  }
  throw new Error(`the command printed no "${label}" line`)
}

export function answerOf(output: string, summaryLabel: string): string {
  const pattern = labelPattern(summaryLabel)
  const lines = output.split('\n')
  const summary = lines.findLastIndex((line) => pattern.test(line))
  if (summary < 1 || lines[summary - 1] !== '') {
    throw new Error(`the command printed no answer above a "${summaryLabel}" line`)
  }
  return lines.slice(0, summary - 1).join('\n')
}
