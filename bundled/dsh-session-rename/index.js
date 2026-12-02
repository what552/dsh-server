/**
 * Rename the receiving session from the human `/rename` command or the
 * agent-facing `session_rename` tool. Both paths call the same service the
 * Web UI's rename action uses, so an explicit rename pins the title.
 */

export const name = 'session-rename'

export const inject = ['commands', 'tools', 'sessionTitle']

/** Agent tool that renames the session the calling model is working in. */
const TOOL_NAME = 'session_rename'

/**
 * Register the command and the tool under the plugin's own scope.
 * @param ctx - Host Context carrying the command, tool, and title services.
 */
export function apply(ctx) {
  const titles = ctx.sessionTitle

  const renameSession = (session, rawTitle) => {
    const title = rawTitle.trim()
    if (title === '') throw new Error('the new title is empty')
    return titles.rename(session, title)
  }

  ctx.effect(() => ctx.commands.register({
    name: 'rename',
    description: 'Rename this session title.',
    input: { hint: '<title>' },
    recordInput: false,
    handler: ({ agent, rawInput }) => {
      try {
        const accepted = renameSession(agent.session, rawInput)
        return {
          kind: 'success',
          text: `Renamed this session to 「${accepted.title}」.`,
          sourceEventSeq: accepted.eventSeq,
        }
      } catch (error) {
        return {
          kind: 'error',
          text: `Rename failed: ${error instanceof Error ? error.message : String(error)}. Usage: /rename <title>`,
        }
      }
    },
  }), 'session-rename: /rename command')

  ctx.effect(() => ctx.tools.register({
    name: TOOL_NAME,
    description: 'Rename the current conversation title. The new title replaces the automatic one and stops further automatic title generation for this session.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'New session title; leading and trailing whitespace is trimmed.',
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Title accepted by the session.' },
          seq: { type: 'integer', description: 'Session event sequence that recorded the title.' },
        },
        required: ['title', 'seq'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Renamed this session to 「${value.title}」 (event seq ${value.seq}).`,
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`${TOOL_NAME} requires an owning agent session`)
      const accepted = renameSession(agent.session, String(args.title))
      return { title: accepted.title, seq: accepted.eventSeq }
    },
  }), 'session-rename: session_rename tool')
}
