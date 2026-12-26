/**
 * Pure viewport-clamping popover placement math for anchored annotation cards
 * and hover previews.
 */

export interface PopoverAnchor {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
}

export interface PopoverSize {
  readonly width: number;
  readonly height: number;
}

export interface PopoverViewport {
  readonly width: number;
  readonly height: number;
}

export interface PopoverSpot {
  readonly top: number;
  readonly left: number;
  readonly placement: 'above' | 'below';
}

export function placePopover(
  anchor: PopoverAnchor,
  size: PopoverSize,
  viewport: PopoverViewport,
  gap = 8,
  margin = 8,
): PopoverSpot {
  const below = anchor.top + anchor.height + gap;
  const above = anchor.top - gap - size.height;
  const roomBelow = below + size.height + margin <= viewport.height;
  const placement: PopoverSpot['placement'] =
    roomBelow || above < margin ? 'below' : 'above';
  const wanted = placement === 'below' ? below : above;
  const maxTop = Math.max(margin, viewport.height - size.height - margin);
  const maxLeft = Math.max(margin, viewport.width - size.width - margin);
  return {
    placement,
    top: Math.min(Math.max(wanted, margin), maxTop),
    left: Math.min(
      Math.max(anchor.left + anchor.width / 2 - size.width / 2, margin),
      maxLeft,
    ),
  };
}
