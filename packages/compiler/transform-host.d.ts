// 这两个转换器只依赖以下 Node 宿主接口，独立安装编译器时也能检查。
declare module "node:path" {
  export function dirname(path: string): string;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...paths: string[]): string;
}

declare namespace NodeJS {
  interface Process {
    cwd(): string;
  }
}
declare var process: NodeJS.Process;
