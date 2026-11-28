export type CalibrationPoint = { x: number; y: number };

export function calibratedWidthMm(
  start: CalibrationPoint,
  end: CalibrationPoint,
  imageWidth: number,
  imageHeight: number,
  segmentMm: number,
): number | null {
  if (imageWidth <= 0 || imageHeight <= 0 || segmentMm <= 0) return null;
  const dx = ((end.x - start.x) / 100) * imageWidth;
  const dy = ((end.y - start.y) / 100) * imageHeight;
  const distance = Math.hypot(dx, dy);
  const width = Math.round((imageWidth / distance) * segmentMm);
  return Number.isFinite(width) && width > 0 ? width : null;
}
