// The shared parts by themselves, each holding more than fits, for the crowded layout check: a page
// of the app reaches only some of them, and never all with long words at once.
import { Delete02Icon, Folder01Icon, PinIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useState, type ReactNode } from 'react'
import {
  DialogLedger,
  DialogList,
  DialogListItem,
  DialogNote,
  DialogOption,
} from '@renderer/components/ui/dialog-parts'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { Badge } from '@renderer/components/ui/badge'
import { Button } from '@renderer/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@renderer/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import { Field, FieldDescription, FieldError, FieldLabel } from '@renderer/components/ui/field'
import { Input } from '@renderer/components/ui/input'
import { Marker, MarkerContent } from '@renderer/components/ui/marker'
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@renderer/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@renderer/components/ui/tooltip'
import { SegmentedControl } from '@renderer/components/segmented-control'

export const LONG = 'refactor-the-session-host-connection-and-its-reconnect-timers-for-slow-relays'
export const WORDS =
  'Keep every reconnect timer of the session host in one place so a slow relay holds'
const PATH = `/Users/someone/Code/${LONG}/${LONG.replaceAll('-', '_')}/connection.ts`
const CHOICES = ['Default', WORDS, LONG, PATH]

const icon = (data: typeof PinIcon) => <HugeiconsIcon icon={data} strokeWidth={1.9} aria-hidden />

function Menus() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline">Menu</Button>} data-gallery-open="" />
      <DropdownMenuContent>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{PATH}</DropdownMenuLabel>
          <DropdownMenuItem>
            {icon(PinIcon)}
            Pin
            <DropdownMenuShortcut>Ctrl+Shift+Alt+P</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem>
            {icon(Folder01Icon)}
            {WORDS}
            <DropdownMenuShortcut>Ctrl+Shift+Alt+Backspace</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem>
            {icon(Folder01Icon)}
            <span className="truncate">{PATH}</span>
            <DropdownMenuShortcut>123,456</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem checked>{WORDS}</DropdownMenuCheckboxItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-gallery-sub="">{WORDS}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {Array.from({ length: 40 }, (_, i) => (
              <DropdownMenuItem key={i}>
                <span className="truncate">{`${LONG}-${i}`}</span>
                <DropdownMenuShortcut>Ctrl+Shift+Alt+{i}</DropdownMenuShortcut>
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem variant="destructive">
          {icon(Delete02Icon)}
          {WORDS}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function Selects() {
  const [value, setValue] = useState(PATH)
  return (
    <Card className="w-80">
      <CardContent className="flex flex-col gap-3">
        <Select value={value} onValueChange={(next) => setValue(String(next))}>
          <SelectTrigger data-gallery-open="">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CHOICES.map((it) => (
              <SelectItem key={it} value={it}>
                {it}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <SegmentedControl
          value={WORDS}
          segments={CHOICES.map((it) => ({ value: it, label: it }))}
          onChange={() => {}}
        />
        <Tabs defaultValue="Default" className="overflow-x-auto">
          <TabsList>
            {['Default', 'Changes', WORDS].map((it) => (
              <TabsTrigger key={it} value={it}>
                {it}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex flex-wrap gap-1.5">
          <Badge>{WORDS}</Badge>
          <Badge variant="secondary">{LONG}</Badge>
        </div>
      </CardContent>
    </Card>
  )
}

function Cards() {
  return (
    <div className="flex w-90 flex-col gap-3">
      <Marker variant="separator">
        <MarkerContent>{PATH}</MarkerContent>
      </Marker>
      <Marker variant="separator">
        <MarkerContent>Context compacted</MarkerContent>
      </Marker>
      <Card>
        <CardHeader>
          <CardTitle>{LONG}</CardTitle>
          <CardDescription>{PATH}</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm">
              Change
            </Button>
          </CardAction>
        </CardHeader>
      </Card>
      <Alert variant="destructive">
        <AlertTitle>{WORDS}</AlertTitle>
        <AlertDescription>{PATH}</AlertDescription>
        <AlertAction>
          <Button variant="outline" size="sm">
            Try it once more
          </Button>
        </AlertAction>
      </Alert>
      <Field>
        <FieldLabel htmlFor="gallery-field">{LONG}</FieldLabel>
        <Input id="gallery-field" defaultValue={PATH} />
        <FieldDescription>{PATH}</FieldDescription>
        <FieldError>{PATH}</FieldError>
      </Field>
      <Empty className="rounded-card border">
        <EmptyHeader>
          <EmptyMedia variant="icon">{icon(Folder01Icon)}</EmptyMedia>
          <EmptyTitle>{LONG}</EmptyTitle>
          <EmptyDescription>{PATH}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  )
}

function Popovers() {
  return (
    <div className="flex gap-3">
      <Popover>
        <PopoverTrigger
          render={<Button variant="outline">Popover</Button>}
          data-gallery-open="popover"
        />
        <PopoverContent>
          <PopoverHeader>
            <PopoverTitle>{LONG}</PopoverTitle>
            <PopoverDescription>{PATH}</PopoverDescription>
          </PopoverHeader>
          <Button size="sm">Move all of them over there</Button>
        </PopoverContent>
      </Popover>
      <Tooltip>
        <TooltipTrigger
          render={<Button variant="outline">Tooltip</Button>}
          data-gallery-open="tooltip"
        />
        <TooltipContent>{PATH}</TooltipContent>
      </Tooltip>
    </div>
  )
}

function ThreeButtons() {
  return (
    <AlertDialog defaultOpen>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{`Save the changes to "${PATH}"?`}</AlertDialogTitle>
          <AlertDialogDescription>{WORDS}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button variant="outline" size="md" className="sm:mr-auto">
            Close without saving any of them
          </Button>
          <AlertDialogCancel>Keep on editing the file</AlertDialogCancel>
          <AlertDialogAction>{WORDS}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function LongDialog() {
  const [checked, setChecked] = useState(false)
  return (
    <Dialog defaultOpen>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{LONG}</DialogTitle>
          <DialogDescription>{PATH}</DialogDescription>
        </DialogHeader>
        <DialogLedger
          rows={[
            { label: 'Goes away', tone: 'gone', items: [PATH, WORDS] },
            { label: 'Stays on this computer', items: [LONG] },
          ]}
        />
        <DialogList>
          {Array.from({ length: 30 }, (_, i) => (
            <DialogListItem key={i} mono icon={Folder01Icon} meta="123,456 files">
              {`${PATH}-${i}`}
            </DialogListItem>
          ))}
        </DialogList>
        <DialogOption checked={checked} onCheckedChange={setChecked} label={PATH} hint={PATH} />
        <DialogNote tone="warn">{PATH}</DialogNote>
        <DialogFooter>
          <Button variant="outline">Cancel</Button>
          <Button>{WORDS}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const PARTS: Record<string, () => ReactNode> = {
  menus: Menus,
  selects: Selects,
  cards: Cards,
  popovers: Popovers,
  'three-buttons': ThreeButtons,
  dialog: LongDialog,
}

export function Gallery({ part }: { part: string }) {
  const Part = PARTS[part]
  return (
    <TooltipProvider>
      <div className="h-screen overflow-auto bg-background p-6">{Part && <Part key={part} />}</div>
    </TooltipProvider>
  )
}
