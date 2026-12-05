/**
 * How far a file is: the one definition the Materials page rows and the sidebar's setup step both read (derived in
 * server/queries/material-status.ts). A file is uploading while its bytes are still arriving (its row is written first;
 * materials route), being read while it has an active job (or finished validating and its reading has not started),
 * unusable if validation refused it, and failed if its jobs failed.
 */
export type MaterialStatus = 'uploading' | 'processing' | 'ready' | 'unusable' | 'failed'

/** A file still on its way to being ready: the course counts it as not read yet, and topics wait for it. */
export function materialInProgress(status: MaterialStatus): boolean {
  return status === 'uploading' || status === 'processing'
}
