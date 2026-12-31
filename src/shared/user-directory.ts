export const USER_DIRECTORY_PATH = "/basepermission/userMsgSearch"
export const DIRECTORY_PAGE_SIZE = 20
export const DIRECTORY_KEY_LIMIT = 80
export const DIRECTORY_TIMEOUT_MS = 10_000

export interface DirectoryUser {
  openId: string
  userName: string
  employeeId: string
  ystId: string
  orgName: string
  pathName: string
  isSelf?: boolean
  isRobot?: boolean
}

export interface DirectoryPage {
  users: DirectoryUser[]
  hasMore: boolean
  /** Opaque account/environment identity. Not an invitation credential. */
  scope: string
}

export interface UserDirectory {
  search(keyword: string): Promise<DirectoryPage>
}

export function validDirectoryKey(key: string) {
  return key.length <= DIRECTORY_KEY_LIMIT && !/\p{Cc}/u.test(key) &&
    (key.match(/[\p{L}\p{Nd}]/gu)?.length ?? 0) >= 2
}
