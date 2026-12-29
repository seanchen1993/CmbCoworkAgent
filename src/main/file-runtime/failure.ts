// Runtime errors can become model input. Never forward raw paths, stderr or script content.
const stages = {
  manifest: "内置环境清单或签名校验失败，请检查安装包是否完整",
  inventory: "运行库文件缺失、多出文件或目录结构异常，请检查安装包是否完整",
  copy: "无法准备独立运行目录，请检查临时目录权限和磁盘空间",
  integrity: "运行库文件完整性校验失败，已停止执行，请检查文件是否被改动或隔离",
  launcher: "文件沙箱程序缺失或校验失败，请完整解压或重新安装",
  start: "无法启动文件沙箱，请检查系统执行策略和 .NET Framework",
  linuxStart: "内置 Linux 沙箱启动失败，请检查安装包完整性及临时目录执行权限",
  linuxNamespace: "系统不允许创建 Linux 隔离环境，请检查用户命名空间和 AppArmor 等系统安全策略",
  linuxMount: "Linux 沙箱挂载失败，请检查系统挂载策略和临时空间",
  linuxLibrary: "Linux 沙箱依赖加载失败，请检查安装包及系统运行库兼容性",
  linuxIsolation: "Linux 沙箱初始化失败，请检查系统资源限制及 seccomp 支持",
  acl: "无法设置或核验目录权限，请检查本地目录的访问权限",
  profile: "无法创建 Windows 隔离配置",
  grant: "无法授予沙箱访问任务文件的权限",
  job: "无法建立 Windows 进程隔离",
  python: "沙箱内的 Python 启动失败，请检查系统执行策略和运行库",
  monitor: "沙箱进程监控失败",
  cleanup: "无法清理沙箱隔离配置",
  timeout: "文件沙箱无响应，已超时终止",
  work: "无法读写或清理任务文件，请检查临时目录权限和磁盘空间"
}

// Only fixed diagnostics from the startup phase can reach the user or model.
export function linuxStartupFailure(stderr: string, code: number | null, spawnError?: string) {
  if (spawnError) return new RuntimeFailure("linuxStart", spawnError)
  if (code === 70) return new RuntimeFailure("linuxIsolation")
  if (/namespace|[ug]id[ _]map|setgroups|userns|loopback:|capset failed/i.test(stderr))
    return new RuntimeFailure("linuxNamespace")
  if (/mount|bind source|pivot_root|newroot|old root|make \/ slave/i.test(stderr)) return new RuntimeFailure("linuxMount")
  if (/shared librar|GLIBC_|libcap\.so|libseccomp\.so/i.test(stderr))
    return new RuntimeFailure("linuxLibrary")
  return new RuntimeFailure("linuxStart")
}

export class RuntimeFailure extends Error {
  constructor(
    stage: keyof typeof stages,
    code?: string,
    readonly pack?: "B" | "C"
  ) {
    const safe =
      code &&
      /^(?:0x[0-9A-F]{8}|EACCES|EPERM|ENOENT|ENOSPC|EROFS|EBUSY|EMFILE|ENAMETOOLONG|EIO)$/.test(
        code
      )
    super(
      (pack ? "内置 " + pack + " · " : "") + stages[stage] + (safe ? "（系统码 " + code + "）" : "")
    )
  }
}

export function runtimeFailure(stage: keyof typeof stages, error: unknown, pack?: "B" | "C") {
  if (error instanceof RuntimeFailure) return error
  const code = (error as NodeJS.ErrnoException | null)?.code
  return new RuntimeFailure(stage, typeof code === "string" ? code : undefined, pack)
}

export function supervisorFailure(stderr: string, exit: number | null) {
  const match = /^(acl|profile|grant|job|python|monitor|cleanup):([0-9A-F]{8})$/.exec(stderr)
  if (match) return new RuntimeFailure(match[1] as keyof typeof stages, "0x" + match[2])
  return new RuntimeFailure(
    "start",
    exit == null ? undefined : "0x" + (exit >>> 0).toString(16).toUpperCase().padStart(8, "0")
  )
}
