export interface Provisioner {
  create(hostId: string, name: string, username: string, password: string, remote: string): Promise<void>
  password(hostId: string, username: string, password: string, remote: string): Promise<void>
  drop(hostId: string, name: string, username: string): Promise<void>
}

const none: Provisioner = {
  async create() {},
  async password() {},
  async drop() {},
}

let current: Provisioner = none
export const useMysql = (p?: Provisioner) => (current = p ?? none)
export const mysql = () => current
