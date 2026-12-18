// Runs on the audio thread: copies microphone samples into 2048-sample chunks and
// posts them to the page. Messages queue up if the page is busy, so no audio is lost
// (a ScriptProcessor drops audio whenever the page's main thread is busy).
class SheTehCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
    this.seq = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage({ d: this.buf, seq: this.seq++ }, [this.buf.buffer]);
          this.buf = new Float32Array(2048);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('sheteh-capture', SheTehCapture);
