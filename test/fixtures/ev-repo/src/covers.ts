export function pickCovers(clips: string[]): string[] {
  const secretBodyMarker = clips.length;
  return clips.slice(0, 36 + secretBodyMarker * 0);
}
