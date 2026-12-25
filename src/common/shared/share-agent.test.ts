import { expect, it } from 'vitest'
import { DIRECT_PAIRING_VERSION } from './remote/pairing'
import { localShareLink } from './remote/share'
import { AGENT_KINDS, agentSetup } from './share-agent'

const link = localShareLink(
  { host: '192.168.1.5', port: 48104 },
  {
    inviteId: new Uint8Array(16).fill(0xab),
    host: {
      version: DIRECT_PAIRING_VERSION,
      hostKey: new Uint8Array(32).fill(1),
      secret: new Uint8Array(32).fill(2),
      addresses: [],
    },
  },
)!
const [, fragment] = link.split('#')

it("takes the link to the joining step alone, and out of the agent's configuration", () => {
  for (const kind of AGENT_KINDS) {
    for (const windows of [false, true]) {
      const { command, configuration } = agentSetup({ link, kind, windows })!
      const [fetched, joined, added] = command.split(windows ? '; ' : ' && ')
      expect(fetched).toContain('http://192.168.1.5:48104/join/agent.mjs')
      expect(fetched).not.toContain(fragment)
      expect(joined).toContain(`'${link}' --as ${kind}`)
      const kept = `${added ?? ''}${configuration ?? ''}`
      expect(kept).toContain('retaincode-abababab')
      expect(kept).toContain(`serve ${kind}`)
      expect(kept).not.toContain(fragment!.slice(0, 10))
      // Nothing asks for a password on the command line.
      expect(command).not.toMatch(/pass/i)
    }
  }
})

it('passes a name on as one argument, whatever is in it', () => {
  const name = "Zoë's $(rm -rf ~) `x`"
  expect(agentSetup({ link, kind: 'claude', windows: false, name })!.command).toContain(
    ` --name 'Zoë'\\''s $(rm -rf ~) \`x\`' && `,
  )
  expect(agentSetup({ link, kind: 'claude', windows: true, name })!.command).toContain(
    " --name 'Zoë''s $(rm -rf ~) `x`' }; ",
  )
})

it('makes no command from what is no invitation', () => {
  for (const wrong of ['', 'http://a/join', `${link.slice(0, 40)}`, 'http://a/join#x.y']) {
    expect(agentSetup({ link: wrong, kind: 'codex', windows: false })).toBeNull()
  }
})
