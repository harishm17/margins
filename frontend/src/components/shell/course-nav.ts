import type { NavCourse } from '@/server/queries/courses'

/** The one short note shown in place of the pages that are not ready. */
export const NOT_READY_REASON = 'Plan, Topics, Ask, Review and the other study pages open once you confirm your topics.'

/** The course is still on steps 1 or 2 of setup: the navigation is the compact setup one. */
export const inFirstSetup = (course: Pick<NavCourse, 'ready'>): boolean => !course.ready
