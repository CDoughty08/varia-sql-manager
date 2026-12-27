// How long the graphics card works on each picture of the canvas. It answers some frames later, and not every computer can.
interface TimerExtension { readonly TIME_ELAPSED_EXT: number; readonly GPU_DISJOINT_EXT: number }

export class CardTimer {
  /** In ms, one for each picture whose answer has come. */
  readonly times: number[] = []
  private readonly gl: WebGL2RenderingContext
  private readonly timer: TimerExtension
  private readonly open: WebGLQuery[] = []

  private constructor(gl: WebGL2RenderingContext, timer: TimerExtension) { this.gl = gl; this.timer = timer }
  static of(renderer: object): CardTimer | undefined {
    const gl = 'gl' in renderer && renderer.gl instanceof WebGL2RenderingContext ? renderer.gl : undefined, timer = gl?.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null | undefined
    return gl && timer ? new CardTimer(gl, timer) : undefined
  }

  around(draw: () => void): void {
    const { gl, timer } = this, query = gl.createQuery()
    this.read()
    gl.beginQuery(timer.TIME_ELAPSED_EXT, query)
    draw()
    gl.endQuery(timer.TIME_ELAPSED_EXT)
    this.open.push(query)
  }
  /** Takes the answers that are there. If the card changed its speed meanwhile, they mean nothing. */
  read(): void {
    const { gl, open } = this, wrong = gl.getParameter(this.timer.GPU_DISJOINT_EXT) as boolean
    while (open.length && gl.getQueryParameter(open[0]!, gl.QUERY_RESULT_AVAILABLE)) {
      const query = open.shift()!, time = gl.getQueryParameter(query, gl.QUERY_RESULT) as number
      gl.deleteQuery(query)
      if (!wrong) this.times.push(time / 1e6)
    }
  }
}
