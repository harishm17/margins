import { z } from 'zod'
import { isDayString, MAX_DAILY_MINUTES, MIN_DAILY_MINUTES } from './plan'

/** The request schemas of a course's exam date and daily study time (plan-settings.ts has the rest). */

export const examDateSchema = z
  .string()
  .refine(isDayString, 'Use a date like 2026-12-14')
  .nullable()

export const dailyMinutesSchema = z.number().int().min(MIN_DAILY_MINUTES).max(MAX_DAILY_MINUTES)
