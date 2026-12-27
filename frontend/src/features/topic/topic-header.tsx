'use client'

import * as React from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { CaretLeft, CaretRight, ChatCircleText, DotsThree, Info, PencilSimple } from '@phosphor-icons/react/dist/ssr'
import { PageHeader } from '@/components/shell/slots'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { apiFetch, isApiError } from '@/lib/api/client'
import { KIND_COPY } from './copy'
import { RegenerateDialog } from './generation-ui'
import { TopicAbout, type TopicAboutProps } from './topic-about'
import { useTopic } from './topic-provider'
import { useTopicView } from './use-topic-view'
import { CONTENT_KINDS, TOOL_VIEWS, VIEW_LABELS, type ContentKind, type ViewId } from './types'

export type TopicNeighbourLink = { id: string; name: string }

// The chat client loads the first time the sheet is asked for, so it is not in the topic page's first load.
const loadAskSheet = () => import('@/features/ask/ask-sheet').then((m) => m.AskSheet)
const AskSheet = dynamic(loadAskSheet)

function EditTopicDialog({
  topicId,
  name,
  open,
  onOpenChange,
}: {
  topicId: string
  name: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const router = useRouter()
  const [value, setValue] = React.useState(name)
  const [error, setError] = React.useState<string | null>(null)
  const [saving, setSaving] = React.useState(false)

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    const next = value.trim()
    if (!next) {
      setError('Give the topic a name.')
      return
    }
    if (next === name) {
      onOpenChange(false)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await apiFetch(`/api/topics/${topicId}`, { method: 'PATCH', json: { name: next } })
      toast.success('Topic renamed')
      onOpenChange(false)
      router.refresh()
    } catch (caught) {
      setError(isApiError(caught) ? caught.message : "Couldn't rename the topic. Try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setValue(name)
          setError(null)
        }
        onOpenChange(next)
      }}
    >
      <DialogContent size="sm">
        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>Edit topic</DialogTitle>
            <DialogDescription>Rename this topic. Its content and progress stay.</DialogDescription>
          </DialogHeader>
          <Field label="Topic name" error={error}>
            <Input autoComplete="off" maxLength={255} value={value} onChange={(event) => setValue(event.target.value)} />
          </Field>
          <DialogFooter>
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The topic's name is the last crumb of the top bar, so the page's own heading is for a screen reader. On a phone in an attempt the small bar has it instead. */
export function TopicHeading({ name }: { name: string }) {
  return <h1 className="sr-only group-data-[attempt]/topic:max-sm:hidden">{name}</h1>
}

/**
 * The top bar's actions for a topic: "Ask about this" (opens the Ask sheet scoped to the topic) and one menu with everything that is
 * not the step itself: the topic's numbers and what it covers, its neighbours, rewriting its content, and rename. A phone, which has
 * no room for the tools beside the path, finds them there too.
 */
export function TopicActions({ courseId, topicId, name, about, previous, next }: { courseId: string; topicId: string; name: string; about: TopicAboutProps; previous: TopicNeighbourLink | null; next: TopicNeighbourLink | null }) {
  const router = useRouter()
  const view = useTopicView()
  const [aboutOpen, setAboutOpen] = React.useState(false)
  const topicHref = (id: string, at: ViewId) => `/courses/${courseId}/topics/${id}?view=${at}`
  const [regenerate, setRegenerate] = React.useState<ContentKind | null>(null)
  const [editing, setEditing] = React.useState(false)
  // The sheet mounts on first use and stays mounted, so the conversation survives closing it.
  const [askOpen, setAskOpen] = React.useState(false)
  const [askMounted, setAskMounted] = React.useState(false)
  const openAsk = () => {
    setAskMounted(true)
    setAskOpen(true)
  }
  const askHref = `/courses/${courseId}/ask?topic=${topicId}`
  // Not while a quiz is being taken: Ask is help, and the quiz is the attempt (the mock exam's focus view has none either).
  const { keysSuspended: quizTaking } = useTopic()

  return (
    <>
      <PageHeader
        actions={
          quizTaking ? null : (
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<ChatCircleText />}
              className="max-sm:hidden"
              onClick={openAsk}
              onPointerEnter={() => void loadAskSheet()}
              onFocus={() => void loadAskSheet()}
            >
              Ask about this
            </Button>
            <IconButton
              label="Ask about this"
              icon={<ChatCircleText />}
              variant="secondary"
              size="sm"
              className="sm:hidden"
              onClick={openAsk}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton label="More actions" icon={<DotsThree weight="bold" />} size="sm" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {TOOL_VIEWS.map((id) => (
                  <DropdownMenuItem key={id} className="sm:hidden" aria-current={view === id ? 'page' : undefined} onSelect={() => router.push(topicHref(topicId, id), { scroll: false })}>
                    {VIEW_LABELS[id]}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator className="sm:hidden" />
                <DropdownMenuItem icon={<Info />} onSelect={() => setAboutOpen(true)}>
                  About this topic
                </DropdownMenuItem>
                {[
                  { target: previous, label: 'Previous topic', icon: <CaretLeft /> },
                  { target: next, label: 'Next topic', icon: <CaretRight /> },
                ].map(({ target, label, icon }) =>
                  target ? (
                    <DropdownMenuItem key={label} icon={icon} onSelect={() => router.push(topicHref(target.id, view))}>
                      {label}: {target.name}
                    </DropdownMenuItem>
                  ) : null
                )}
                <DropdownMenuSeparator />
                {CONTENT_KINDS.map((kind) => (
                  <DropdownMenuItem key={kind} onSelect={() => setRegenerate(kind)}>
                    {KIND_COPY[kind].regenerate}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem icon={<ChatCircleText />} onSelect={() => router.push(askHref)}>
                  Open in Ask
                </DropdownMenuItem>
                <DropdownMenuItem icon={<PencilSimple />} onSelect={() => setEditing(true)}>
                  Edit topic
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
          )
        }
      />
      {regenerate ? (
        <RegenerateDialog
          key={regenerate}
          kind={regenerate}
          open
          onOpenChange={(open) => {
            if (!open) setRegenerate(null)
          }}
        />
      ) : null}
      <TopicAbout name={name} {...about} open={aboutOpen} onOpenChange={setAboutOpen} />
      {askMounted ? (
        <AskSheet courseId={courseId} topicId={topicId} topicName={name} open={askOpen} onOpenChange={setAskOpen} />
      ) : null}
      <EditTopicDialog topicId={topicId} name={name} open={editing} onOpenChange={setEditing} />
    </>
  )
}
