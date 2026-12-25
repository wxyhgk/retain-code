import { Dialog, DialogContent } from '@renderer/components/ui/dialog'
import { closeHandoffDialog, useHandoffStore } from '@renderer/stores/handoff'
import { FetchForm } from './fetch-form'
import { GiveForm } from './give-form'
import { TakeForm } from './take-form'

/** Handing a session over and taking one, one at a time. */
export function HandoffDialog() {
  const ask = useHandoffStore((s) => s.ask)
  const open = useHandoffStore((s) => s.open)
  const number = useHandoffStore((s) => s.number)
  if (!ask) return null
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Work under way ends by its own button alone, not by a press beside the dialog.
        if (!next && !useHandoffStore.getState().busy) closeHandoffDialog()
      }}
    >
      <DialogContent size="form">
        {ask.kind === 'give' && <GiveForm key={number} {...ask} />}
        {ask.kind === 'fetch' && <FetchForm key={number} {...ask} />}
        {ask.kind === 'take' && <TakeForm key={number} path={ask.path} />}
      </DialogContent>
    </Dialog>
  )
}
