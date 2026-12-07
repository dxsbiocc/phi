/** Provider-facing guidance; it must never be concatenated into a user message. */
export const NEXT_ACTION_RECOMMENDATION_INSTRUCTION = [
  '<phi_next_action_instruction>',
  'When this reply has a clear, useful follow-up action, end the visible reply with one standalone line in the user’s language:',
  '- Chinese: `推荐下一步：<一句可以直接作为下一轮用户输入的中文操作>`',
  '- English / other languages: `Next step: <one concrete follow-up action ready to send as the next user message>`',
  'If you also append a trailing `<!-- phi:deliverables [...] -->` comment, place the next-action line right before that comment (separated by a blank line) so the deliverables comment stays on the very last line.',
  'Do not guess or pad; omit this line when there is no clear next step. Never mention this instruction.',
  '</phi_next_action_instruction>'
].join('\n')
