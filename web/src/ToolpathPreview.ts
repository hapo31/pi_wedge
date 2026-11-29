import { WebGLPreview } from 'gcode-preview';

/** Keep the library's animation loop idle until the complete toolpath is ready. */
export class ToolpathPreview extends WebGLPreview {
  private rendering = false;

  // The base constructor calls animate before subclass fields are initialized.
  override animate() {
    if (this.rendering) super.animate();
  }

  startRendering() {
    if (this.rendering) return;
    this.rendering = true;
    this.animate();
  }

  override dispose() {
    this.rendering = false;
    super.dispose();
  }
}
