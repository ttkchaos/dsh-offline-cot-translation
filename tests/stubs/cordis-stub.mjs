/** 测试专用 peer stub：把 @deepseek-ai/cordis 解析到本地最小 Service 基类。 */
export class Service {
  constructor(ctx, name) {
    this.ctx = ctx
    this.name = name
  }
}