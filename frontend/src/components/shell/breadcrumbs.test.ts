import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCrumbs, mobileContext } from './breadcrumbs'

const nav = [
  { id: 'c1', name: 'CS 161 Algorithms', topics: [{ id: 't1', name: 'Graph traversal' }] },
]

test('home and new course', () => {
  assert.deepEqual(buildCrumbs('/home', nav), [{ label: 'Home' }])
  assert.deepEqual(buildCrumbs('/courses/new', nav), [{ label: 'Home', href: '/home' }, { label: 'New course' }])
})

test('topic page: course, topic name', () => {
  assert.deepEqual(buildCrumbs('/courses/c1/topics/t1', nav), [
    { label: 'CS 161 Algorithms', href: '/courses/c1' },
    { label: 'Graph traversal' },
  ])
})

test('an unknown course still gets a sensible crumb', () => {
  assert.deepEqual(buildCrumbs('/courses/zzz/topics', nav)[0], { label: 'Course', href: '/courses/zzz' })
})

test('on a phone the pages above are named over the page', () => {
  const at = (path: string) => mobileContext(buildCrumbs(path, nav))
  assert.deepEqual(at('/courses/c1/topics/t1'), { title: 'Graph traversal', context: 'CS 161 Algorithms' })
  assert.deepEqual(at('/courses/c1'), { title: 'CS 161 Algorithms', context: null })
  assert.deepEqual(at('/courses/c1/plan'), { title: 'Plan', context: 'CS 161 Algorithms' })
  assert.deepEqual(at('/courses/c1/exams/e1/results/s1'), { title: 'Results', context: 'CS 161 Algorithms / Mock exams / Exam' })
  assert.deepEqual(at('/home'), { title: 'Home', context: null })
})
