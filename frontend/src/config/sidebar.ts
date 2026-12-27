export const SIDEBAR_KEY = 'margins:sidebar'
/** The choice on a topic page, kept apart: a study step starts with the rail where the window is narrow, every other page with the wide sidebar. */
export const STUDY_SIDEBAR_KEY = 'margins:sidebar-study'

const STUDY_PATH = '^/courses/[^/]+/topics/[^/]+'

/** From this width the labelled sidebar (248px) fits beside a topic's page and its margin; under it a topic page starts with the rail. */
export const STUDY_SIDEBAR_FITS = '(min-width: 1360px)'

/** One topic's page (a study step), where the work gets the width. */
export const isStudyPath = (pathname: string): boolean => new RegExp(STUDY_PATH).test(pathname)

/** Runs before first paint so a sidebar that starts as the rail never flashes open. */
export const SIDEBAR_INIT_SCRIPT = `try{var s=new RegExp('${STUDY_PATH}').test(location.pathname),v=localStorage.getItem(s?'${STUDY_SIDEBAR_KEY}':'${SIDEBAR_KEY}');if(v?v==='collapsed':s&&!matchMedia('${STUDY_SIDEBAR_FITS}').matches)document.documentElement.dataset.sidebar='collapsed'}catch(e){}`
