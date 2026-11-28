import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { Crosshair } from 'lucide-react';
import { calibratedWidthMm } from './floorPlanCalibration';
import type { CalibrationPoint } from './floorPlanCalibration';

const secondary = 'min-h-11 rounded-lg border border-neutral-300 px-3 text-sm font-medium hover:bg-neutral-100';
const initialCursor = { x: 50, y: 50 };
const arrows: Record<string, CalibrationPoint> = {
  ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
};
const clamp = (value: number) => Math.min(100, Math.max(0, value));

export default function FloorPlanCalibrationPreview({ url, onApply }: {
  url: string;
  onApply: (widthMm: number) => void;
}) {
  const [active, setActive] = useState(false);
  const [points, setPoints] = useState<CalibrationPoint[]>([]);
  const [cursor, setCursor] = useState(initialCursor);
  const [length, setLength] = useState('');
  const [unit, setUnit] = useState<'mm' | 'cm'>('mm');
  const [error, setError] = useState('');
  const image = useRef<HTMLImageElement>(null);
  const instructions = useId();
  const picking = active && points.length < 2;

  function resetPoints() {
    setPoints([]);
    setCursor(initialCursor);
    setLength('');
    setError('');
  }

  function selectPoint(event: MouseEvent<HTMLButtonElement>) {
    const rect = image.current?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return;
    const point = event.detail === 0 ? cursor : {
      x: clamp(((event.clientX - rect.left) / rect.width) * 100),
      y: clamp(((event.clientY - rect.top) / rect.height) * 100),
    };
    if (points[0]?.x === point.x && points[0]?.y === point.y) {
      setError('시작점과 다른 위치를 선택해주세요.');
      return;
    }
    setCursor(point);
    setError('');
    setPoints(previous => previous.length < 2 ? [...previous, point] : previous);
  }

  function moveCursor(event: KeyboardEvent<HTMLButtonElement>) {
    const direction = arrows[event.key];
    if (!direction) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.1 : 1;
    setCursor(current => ({ x: clamp(current.x + direction.x * step), y: clamp(current.y + direction.y * step) }));
  }

  function applyWidth() {
    const element = image.current;
    if (!element || points.length !== 2) return;
    const segmentMm = Number(length) * (unit === 'cm' ? 10 : 1);
    if (!Number.isFinite(segmentMm) || segmentMm <= 0) {
      setError('두 점 사이의 실제 길이를 입력해주세요.');
      return;
    }
    const width = calibratedWidthMm(points[0], points[1], element.naturalWidth, element.naturalHeight, segmentMm);
    if (width === null || width > 10_000_000) {
      setError('계산한 전체 너비가 1~10,000,000 mm 범위를 벗어났습니다. 점과 입력 길이를 확인해주세요.');
      return;
    }
    onApply(width);
    resetPoints();
    setActive(false);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <>
            <button type="button" className={secondary} onClick={resetPoints}>점 다시 선택</button>
            <button type="button" className={secondary} onClick={() => { resetPoints(); setActive(false); }}>보정 취소</button>
          </>
        ) : (
          <button type="button" className={`${secondary} inline-flex items-center gap-2`} onClick={() => setActive(true)}>
            <Crosshair size={16} aria-hidden="true" /> 두 점으로 너비 보정
          </button>
        )}
      </div>
      {active && <p id={instructions} role="status" className="text-sm text-neutral-700">
        {points.length === 0 ? '길이를 아는 선분의 시작점을 선택하세요.'
          : picking ? '선분의 끝점을 선택하세요.' : '두 점 사이의 실제 길이를 입력하세요.'}
        {picking && ' 키보드는 방향키로 이동하고 Enter로 점을 선택할 수 있습니다.'}
      </p>}
      <div className="relative w-fit max-w-full rounded-lg bg-neutral-50 ring-1 ring-inset ring-neutral-200">
        <img ref={image} src={url} alt="등록할 도면 미리보기" draggable={false}
          className={`${active ? 'max-h-[65vh]' : 'max-h-64'} block h-auto w-auto max-w-full rounded-lg`} />
        {picking && <button type="button" aria-label={points.length === 0 ? '시작점 선택' : '끝점 선택'}
          aria-describedby={instructions} onClick={selectPoint} onKeyDown={moveCursor}
          className="peer absolute inset-0 z-10 cursor-crosshair rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-700" />}
        {active && <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full overflow-visible">
          {points.length === 2 && <line x1={`${points[0].x}%`} y1={`${points[0].y}%`}
            x2={`${points[1].x}%`} y2={`${points[1].y}%`} stroke="#1d4ed8" strokeWidth="3" strokeDasharray="6 4" />}
          {points.map((point, index) => <circle key={index} cx={`${point.x}%`} cy={`${point.y}%`} r="5"
            fill="#1d4ed8" stroke="white" strokeWidth="2" />)}
          {picking && <circle cx={`${cursor.x}%`} cy={`${cursor.y}%`} r="7" fill="none" stroke="#1d4ed8"
            strokeWidth="2" className="hidden peer-focus-visible:block" />}
        </svg>}
      </div>
      {active && !picking && <div className="flex flex-wrap items-end gap-2">
        <label className="text-sm font-medium">두 점 사이의 실제 길이
          <input type="number" inputMode="decimal" step="any" autoFocus value={length}
            onChange={event => { setLength(event.target.value); setError(''); }}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); applyWidth(); } }}
            className="mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 px-3 text-base" />
        </label>
        <select aria-label="실제 길이 단위" value={unit} onChange={event => setUnit(event.target.value === 'cm' ? 'cm' : 'mm')}
          className="min-h-11 rounded-lg border border-neutral-300 bg-white px-3 text-sm">
          <option value="mm">mm</option><option value="cm">cm</option>
        </select>
        <button type="button" onClick={applyWidth}
          className="min-h-11 rounded-lg bg-blue-700 px-3 text-sm font-semibold text-white hover:bg-blue-800">너비 적용</button>
      </div>}
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
    </div>
  );
}
