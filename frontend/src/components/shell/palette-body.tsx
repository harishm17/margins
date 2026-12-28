'use client'

import * as React from 'react'
import { useParams, useRouter } from 'next/navigation'
import { Command } from 'cmdk'
import { signOut } from '@/lib/auth/browser'
import { useTheme } from 'next-themes'
import {
  ArrowsClockwise,
  BookOpenText,
  CalendarCheck,
  CaretRight,
  ChatCircleText,
  CircleHalf,
  Clock,
  Exam,
  TreeStructure,
  FileText,
  GearSix,
  ListBullets,
  Microphone,
  Plus,
  SignOut,
  UploadSimple,
} from '@phosphor-icons/react/dist/ssr'
import { Kbd, KeyHint } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { PaletteHeader, paletteInput } from './palette-header'
import { readRecent, rememberId } from './palette-recent'
import { paletteFilter, paletteItem } from './palette-search'
import { useShell } from './shell-provider'

type Entry = {
  /** Unique id, also what "recent" stores. */
  id: string
  label: string
  /** Quiet text after the label, e.g. the course a topic belongs to. */
  hint?: string
  icon: React.ElementType
  group: 'Topics' | 'Files' | 'Courses' | 'Commands'
  keywords?: string[]
  run: (ctx: { router: ReturnType<typeof useRouter> }) => void
  /** Whether to remember it under "Recent". Actions that change state are not remembered. */
  remember?: boolean
}

const itemClass = cn(
  'flex min-h-10 pointer-coarse:min-h-11 cursor-default select-none items-center gap-3 rounded-control px-3 text-[13.5px] text-fg outline-none',
  'data-[selected=true]:bg-surface-2 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-fg-3'
)

/** The label, and after it the course or unit; on a phone the hint goes on a second line so a truncated name can still be told apart. */
function EntryText({ entry }: { entry: Entry }) {
  return (
    <span className="flex min-w-0 flex-col max-sm:py-1 sm:flex-row sm:items-center sm:gap-3">
      <span className="min-w-0 break-words">{entry.label}</span>
      {entry.hint ? <span className="min-w-0 break-words text-small text-fg-3">{entry.hint}</span> : null}
    </span>
  )
}

const headingClass =
  '[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:text-fg-3'

/** Where the selection starts and ends. */
export type Caret = [start: number, end: number]

/** `early` is what was typed in the palette's stand-in box before this code was here, and `caretRef` its caret; `early` is null when there was no such box. */
export function PaletteBody({ early, caretRef }: { early: string | null; caretRef: React.RefObject<Caret> }) {
  const { nav, overlays } = useShell()
  const router = useRouter()
  const params = useParams<{ courseId?: string }>()
  const { resolvedTheme, setTheme } = useTheme()
  const [search, setSearch] = React.useState(early ?? '')
  // The stand-in box had the focus and is gone now: take it over at once, so no key is lost between the two. Without one the
  // dialog places the focus itself, and notes where to give it back.
  const inputRef = React.useRef<HTMLInputElement>(null)
  React.useLayoutEffect(() => {
    const input = inputRef.current
    if (early === null || !input) return
    input.focus()
    input.setSelectionRange(...caretRef.current)
    // Once, as the palette takes over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Commands (new course, theme, settings, sign out) stay out of a blank search: they show for ">" or "Show commands".
  const [showCommands, setShowCommands] = React.useState(false)
  const commandMode = showCommands || search.startsWith('>')
  // The body mounts when the palette opens, so this reads the recent list fresh each time.
  const [recent] = React.useState<string[]>(readRecent)

  const currentCourse = nav.find((course) => course.id === params.courseId) ?? nav[0]

  const entries = React.useMemo<Entry[]>(() => {
    const list: Entry[] = []
    const ordered = [...nav].sort((a, b) => Number(b.id === params.courseId) - Number(a.id === params.courseId))
    for (const course of ordered) {
      for (const topic of course.topics) {
        const unit = course.units.find((item) => item.id === topic.unitId)?.title
        list.push({
          id: `topic:${topic.id}`,
          label: topic.name,
          hint: course.id === params.courseId ? unit : unit ? `${course.name}, ${unit}` : course.name,
          icon: ListBullets,
          group: 'Topics',
          keywords: unit ? [course.name, unit] : [course.name],
          remember: true,
          run: ({ router }) => router.push(`/courses/${course.id}/topics/${topic.id}`),
        })
      }
      // Files open the way "Open file" on the Materials page opens them: the file itself, in a new tab.
      for (const file of course.files) {
        list.push({
          id: `file:${file.id}`,
          label: file.filename,
          hint: course.id === params.courseId ? undefined : course.name,
          icon: FileText,
          group: 'Files',
          keywords: [course.name],
          remember: true,
          run: () => window.open(`/api/materials/${file.id}/file`, '_blank', 'noopener'),
        })
      }
    }
    for (const course of nav) {
      list.push({
        id: `course:${course.id}`,
        label: course.name,
        icon: BookOpenText,
        group: 'Courses',
        remember: true,
        run: ({ router }) => router.push(`/courses/${course.id}`),
      })
    }
    list.push({ id: 'action:new-course', label: 'New course', icon: Plus, group: 'Commands', run: ({ router }) => router.push('/courses/new') })
    if (currentCourse) {
      const base = `/courses/${currentCourse.id}`
      list.push(
        { id: 'action:upload', label: 'Upload materials', icon: UploadSimple, group: 'Commands', keywords: ['files', 'add'], run: ({ router }) => router.push(`${base}/materials`) },
        { id: 'action:ask', label: 'Ask a question', icon: ChatCircleText, group: 'Commands', run: ({ router }) => router.push(`${base}/ask`) },
        { id: 'action:new-exam', label: 'New mock exam', icon: Exam, group: 'Commands', run: ({ router }) => router.push(`${base}/exams/new`) },
        { id: 'action:plan', label: 'Open the plan', icon: CalendarCheck, group: 'Commands', keywords: ['today', 'schedule', 'exam date'], run: ({ router }) => router.push(`${base}/plan`) },
        { id: 'action:review', label: 'Review what is due', icon: ArrowsClockwise, group: 'Commands', keywords: ['retry', 'missed'], run: ({ router }) => router.push(`${base}/review`) },
        { id: 'action:map', label: 'Open the map', icon: TreeStructure, group: 'Commands', keywords: ['concepts', 'graph', 'prerequisites'], run: ({ router }) => router.push(`${base}/map`) },
        { id: 'action:voice', label: 'Start voice practice', icon: Microphone, group: 'Commands', keywords: ['speak', 'talk', 'oral'], run: ({ router }) => router.push(`${base}/review/voice`) }
      )
    }
    list.push(
      {
        id: 'action:theme',
        label: 'Toggle theme',
        icon: CircleHalf,
        group: 'Commands',
        keywords: ['dark', 'light'],
        run: () => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark'),
      },
      { id: 'action:settings', label: 'Settings', icon: GearSix, group: 'Commands', keywords: ['account', 'allowance', 'delete'], run: ({ router }) => router.push('/settings') },
      { id: 'action:sign-out', label: 'Sign out', icon: SignOut, group: 'Commands', run: () => void signOut({ callbackUrl: '/login' }) }
    )
    return list
  }, [nav, params.courseId, currentCourse, resolvedTheme, setTheme])

  const recentEntries = recent
    .map((id) => entries.find((entry) => entry.id === id))
    .filter((entry): entry is Entry => !!entry)

  function select(entry: Entry) {
    overlays.set('palette', false)
    if (entry.remember) rememberId(entry.id)
    entry.run({ router })
  }

  const groups: Entry['group'][] = commandMode ? ['Commands'] : ['Topics', 'Files', 'Courses', 'Commands']

  const renderItem = (entry: Entry, prefix = '') => {
    const Icon = entry.icon
    return (
      <Command.Item
        key={prefix + entry.id}
        {...paletteItem(entry, prefix)}
        onSelect={() => select(entry)}
        className={itemClass}
      >
        <Icon aria-hidden="true" />
        <EntryText entry={entry} />
        <CaretRight aria-hidden="true" className="ml-auto !size-3 opacity-0 [[data-selected=true]_&]:opacity-100" />
      </Command.Item>
    )
  }

  return (
    <Command loop label="Search and commands" filter={(value, term, keywords) => paletteFilter(value, term.replace(/^>\s*/, ''), keywords)}>
            <PaletteHeader>
              <Command.Input ref={inputRef} value={search} onValueChange={setSearch} {...paletteInput} />
            </PaletteHeader>
            <Command.List className="max-h-[min(380px,50vh)] overflow-y-auto p-2">
              {search === '' && !commandMode ? null : (
                <Command.Empty className="px-3 py-8 text-center text-small text-fg-2">
                  Nothing matches &ldquo;{search.replace(/^>\s*/, '')}&rdquo;.
                </Command.Empty>
              )}
              {search === '' && !commandMode && recentEntries.length === 0 ? (
                <p className="px-3 py-8 text-center text-small text-fg-2">Type to search your courses, topics and files.</p>
              ) : null}
              {search === '' && !commandMode && recentEntries.length > 0 ? (
                <Command.Group heading="Recent" className={headingClass}>
                  {recentEntries.map((entry) => (
                    <Command.Item
                      key={`recent:${entry.id}`}
                      {...paletteItem(entry, 'recent:')}
                      onSelect={() => select(entry)}
                      className={itemClass}
                    >
                      <Clock aria-hidden="true" />
                      <EntryText entry={entry} />
                    </Command.Item>
                  ))}
                </Command.Group>
              ) : null}
              {(search === '' && !commandMode ? [] : groups).map((group) => {
                const items = entries.filter((entry) => entry.group === group)
                if (items.length === 0) return null
                return (
                  <Command.Group key={group} heading={group} className={headingClass}>
                    {items.map((entry) => renderItem(entry))}
                  </Command.Group>
                )
              })}
            </Command.List>
            <div className="flex items-center gap-4 border-t border-border px-4 py-2 text-caption font-normal text-fg-3">
              <KeyHint className="flex items-center gap-4">
                <span className="flex items-center gap-1.5">
                  <Kbd aria-label="Up arrow">&uarr;</Kbd>
                  <Kbd aria-label="Down arrow">&darr;</Kbd>
                  Navigate
                </span>
                <span className="flex items-center gap-1.5">
                  <Kbd>Enter</Kbd>
                  Open
                </span>
              </KeyHint>
              {/* Outside the key hints: those hide on a phone, and commands must stay reachable there. */}
              {commandMode ? null : (
                <button
                  type="button"
                  onClick={() => setShowCommands(true)}
                  className="inline-flex min-h-6 items-center rounded-chip text-small text-fg-2 underline-offset-2 hover:text-fg hover:underline pointer-coarse:min-h-11 sm:ml-auto"
                >
                  Show commands
                </button>
              )}
            </div>
          </Command>
  )
}
