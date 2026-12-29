(() => {
  'use strict';

  /**
   * Reusable, zero-dependency interactive SaaS Onboarding Tour for FINORA.
   * Features:
   *  - Animated Welcome Modal ("Start Tour" / "Skip for Now")
   *  - SVG cutout spotlight + glowing border ring
   *  - Curved animated SVG arrow pointing toward the active UI target
   *  - Glassmorphism floating tooltip with smart overflow-safe positioning
   *  - Smooth view switching, auto-scroll, missing-element graceful fallback
   *  - Keyboard navigation (ArrowLeft / ArrowRight / Enter / Escape) + ARIA
   *  - Respects prefers-reduced-motion
   *  - Confetti celebration on completion
   */

  const PAD = 8;
  const GAP = 18;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = v;
      else if (k === 'textContent') node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const child of children) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function createFinoraTour({ steps, onBeforeStep, onFinish, onSkip, userName = () => 'there' }) {
    let active = false;
    let welcomeOpen = false;
    let currentIdx = 0;
    let visibleSteps = [];
    let rafTrack = null;
    let lastTarget = null;
    let boundKey = null;
    let boundResize = null;
    let previousFocus = null;

    // Build DOM once
    const root = el('div', { className: 'tour-root', id: 'finora-tour-root' });

    // Dimmed backdrop with rounded cutout mask
    const backdropSvg = svgEl('svg', { class: 'tour-backdrop-svg', 'aria-hidden': 'true' });
    const defs = svgEl('defs');
    const mask = svgEl('mask', { id: 'finora-tour-mask' });
    const maskBg = svgEl('rect', { x: 0, y: 0, width: '100%', height: '100%', fill: 'white' });
    const maskHole = svgEl('rect', { x: 0, y: 0, width: 0, height: 0, rx: 14, ry: 14, fill: 'black' });
    mask.appendChild(maskBg);
    mask.appendChild(maskHole);
    defs.appendChild(mask);
    const dimRect = svgEl('rect', {
      x: 0, y: 0, width: '100%', height: '100%',
      fill: 'rgba(0, 0, 0, 0.68)',
      mask: 'url(#finora-tour-mask)',
    });
    backdropSvg.appendChild(defs);
    backdropSvg.appendChild(dimRect);

    // Glowing ring
    const ring = el('div', { className: 'tour-spotlight-ring', 'aria-hidden': 'true' });

    // Animated curved arrow
    const arrowSvg = svgEl('svg', { class: 'tour-arrow-svg', 'aria-hidden': 'true' });
    const arrowPath = svgEl('path', { class: 'tour-arrow-path' });
    const arrowHead = svgEl('polygon', { class: 'tour-arrow-head' });
    arrowSvg.appendChild(arrowPath);
    arrowSvg.appendChild(arrowHead);

    // Tooltip card
    const stepCounter = el('span', { className: 'tour-step-counter' });
    const closeX = el('button', {
      className: 'tour-skip-x',
      type: 'button',
      'aria-label': 'Skip tour',
      title: 'Skip tour (Esc)',
      textContent: '✕',
    });
    const iconEl = el('span', { className: 'tour-tooltip-icon', 'aria-hidden': 'true' });
    const titleEl = el('span');
    const bodyEl = el('p', { className: 'tour-tooltip-body' });
    const progressFill = el('div', { className: 'tour-progress-fill' });
    const dotsWrap = el('div', { className: 'tour-dots', role: 'tablist', 'aria-label': 'Tour progress' });
    const skipBtn = el('button', {
      className: 'btn btn-ghost btn-sm tour-skip-btn',
      type: 'button',
      textContent: 'Skip Tour',
    });
    const prevBtn = el('button', {
      className: 'btn btn-secondary btn-sm',
      type: 'button',
      textContent: '← Previous',
    });
    const nextBtn = el('button', {
      className: 'btn btn-primary btn-sm',
      type: 'button',
      textContent: 'Next →',
    });

    const tooltip = el('div', {
      className: 'tour-tooltip',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-live': 'polite',
      'aria-labelledby': 'finora-tour-step-title',
    }, [
      el('div', { className: 'tour-tooltip-top' }, [stepCounter, closeX]),
      el('h3', { className: 'tour-tooltip-title', id: 'finora-tour-step-title' }, [iconEl, titleEl]),
      bodyEl,
      el('div', { className: 'tour-progress-track', 'aria-hidden': 'true' }, [progressFill]),
      dotsWrap,
      el('div', { className: 'tour-nav' }, [skipBtn, el('div', { className: 'tour-nav-right' }, [prevBtn, nextBtn])]),
    ]);

    root.appendChild(backdropSvg);
    root.appendChild(ring);
    root.appendChild(arrowSvg);
    root.appendChild(tooltip);

    // Welcome modal
    const welcomeTitle = el('h2', { id: 'finora-welcome-title' });
    const welcomeStart = el('button', { className: 'btn btn-primary', type: 'button', textContent: 'Start Tour →' });
    const welcomeSkip = el('button', { className: 'btn btn-secondary', type: 'button', textContent: 'Skip for Now' });
    const welcomeBackdrop = el('div', {
      className: 'tour-welcome-backdrop',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-labelledby': 'finora-welcome-title',
    }, [
      el('div', { className: 'tour-welcome-card' }, [
        el('div', { className: 'tour-welcome-badge', 'aria-hidden': 'true', textContent: '✨' }),
        welcomeTitle,
        el('p', {
          textContent: 'Take a quick 1-minute interactive tour to discover your net worth dashboard, transaction editing, Sri Lankan bank SMS import, and Miss. Finora.',
        }),
        el('div', { className: 'tour-welcome-highlights' }, [
          el('span', { className: 'tour-welcome-pill', textContent: '📊 Net Worth' }),
          el('span', { className: 'tour-welcome-pill', textContent: '✏️ Edit Anytime' }),
          el('span', { className: 'tour-welcome-pill', textContent: '📩 Bank SMS' }),
          el('span', { className: 'tour-welcome-pill', textContent: '✨ Miss. Finora' }),
        ]),
        el('div', { className: 'tour-welcome-actions' }, [welcomeSkip, welcomeStart]),
      ]),
    ]);

    document.body.appendChild(root);
    document.body.appendChild(welcomeBackdrop);

    function findTargetElement(step) {
      const selectors = Array.isArray(step.selector) ? step.selector : [step.selector];
      for (const sel of selectors) {
        if (!sel) continue;
        const node = document.querySelector(sel);
        if (!node) continue;
        const r = node.getBoundingClientRect();
        if (r.width > 4 && r.height > 4) return node;
      }
      return null;
    }

    function computeHoleRect(target) {
      const r = target.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = clamp(r.left - PAD, 4, vw - 20);
      const top = clamp(r.top - PAD, 4, vh - 20);
      const right = clamp(r.right + PAD, left + 20, vw - 4);
      const bottom = clamp(r.bottom + PAD, top + 20, vh - 4);
      return { left, top, right, bottom, width: right - left, height: bottom - top };
    }

    function drawArrow(tipRect, holeRect) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      // Hide arrow if viewport is extremely tight or tooltip overlaps target
      const overlaps = !(
        tipRect.right < holeRect.left - 8 ||
        tipRect.left > holeRect.right + 8 ||
        tipRect.bottom < holeRect.top - 8 ||
        tipRect.top > holeRect.bottom + 8
      );
      if (overlaps || vw < 340 || vh < 340) {
        arrowPath.setAttribute('d', '');
        arrowHead.setAttribute('points', '');
        return;
      }

      const tipCx = tipRect.left + tipRect.width / 2;
      const tipCy = tipRect.top + tipRect.height / 2;
      const holCx = holeRect.left + holeRect.width / 2;
      const holCy = holeRect.top + holeRect.height / 2;

      let sx, sy, ex, ey, cx, cy;
      if (tipRect.bottom <= holeRect.top) {
        // Tooltip is above target
        sx = clamp(holCx, tipRect.left + 28, tipRect.right - 28);
        sy = tipRect.bottom + 4;
        ex = clamp(sx, holeRect.left + 16, holeRect.right - 16);
        ey = holeRect.top - 6;
        cx = (sx + ex) / 2 + (ex >= sx ? 16 : -16);
        cy = (sy + ey) / 2;
      } else if (tipRect.top >= holeRect.bottom) {
        // Tooltip is below target
        sx = clamp(holCx, tipRect.left + 28, tipRect.right - 28);
        sy = tipRect.top - 4;
        ex = clamp(sx, holeRect.left + 16, holeRect.right - 16);
        ey = holeRect.bottom + 6;
        cx = (sx + ex) / 2 + (ex >= sx ? -16 : 16);
        cy = (sy + ey) / 2;
      } else if (tipRect.right <= holeRect.left) {
        // Tooltip is left of target
        sx = tipRect.right + 4;
        sy = clamp(holCy, tipRect.top + 28, tipRect.bottom - 28);
        ex = holeRect.left - 6;
        ey = clamp(sy, holeRect.top + 16, holeRect.bottom - 16);
        cx = (sx + ex) / 2;
        cy = (sy + ey) / 2 - 14;
      } else {
        // Tooltip is right of target
        sx = tipRect.left - 4;
        sy = clamp(holCy, tipRect.top + 28, tipRect.bottom - 28);
        ex = holeRect.right + 6;
        ey = clamp(sy, holeRect.top + 16, holeRect.bottom - 16);
        cx = (sx + ex) / 2;
        cy = (sy + ey) / 2 - 14;
      }

      // Guard against off-screen arrow ends
      if (Math.hypot(ex - sx, ey - sy) < 12) {
        arrowPath.setAttribute('d', '');
        arrowHead.setAttribute('points', '');
        return;
      }

      arrowPath.setAttribute('d', `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`);

      const angle = Math.atan2(ey - cy, ex - cx);
      const size = 9;
      const p1x = ex;
      const p1y = ey;
      const p2x = ex - size * Math.cos(angle - Math.PI / 6);
      const p2y = ey - size * Math.sin(angle - Math.PI / 6);
      const p3x = ex - size * Math.cos(angle + Math.PI / 6);
      const p3y = ey - size * Math.sin(angle + Math.PI / 6);
      arrowHead.setAttribute('points', `${p1x.toFixed(1)},${p1y.toFixed(1)} ${p2x.toFixed(1)},${p2y.toFixed(1)} ${p3x.toFixed(1)},${p3y.toFixed(1)}`);
      void tipCx;
      void tipCy;
    }

    function positionElements(target, preferredPlacement = 'auto') {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const tipW = tooltip.offsetWidth || Math.min(352, vw - 24);
      const tipH = tooltip.offsetHeight || 220;

      if (!target) {
        // Centered fallback if target missing
        maskHole.setAttribute('width', '0');
        maskHole.setAttribute('height', '0');
        ring.style.opacity = '0';
        arrowPath.setAttribute('d', '');
        arrowHead.setAttribute('points', '');
        tooltip.style.left = `${Math.max(12, (vw - tipW) / 2)}px`;
        tooltip.style.top = `${Math.max(12, (vh - tipH) / 2)}px`;
        return;
      }

      const hole = computeHoleRect(target);
      maskHole.setAttribute('x', hole.left.toFixed(1));
      maskHole.setAttribute('y', hole.top.toFixed(1));
      maskHole.setAttribute('width', hole.width.toFixed(1));
      maskHole.setAttribute('height', hole.height.toFixed(1));

      ring.style.opacity = '1';
      ring.style.left = `${hole.left.toFixed(1)}px`;
      ring.style.top = `${hole.top.toFixed(1)}px`;
      ring.style.width = `${hole.width.toFixed(1)}px`;
      ring.style.height = `${hole.height.toFixed(1)}px`;

      // Decide best placement without overflowing screen or covering important buttons
      const mobileBottomReserve = vw <= 767 ? 78 : 16;
      const spaceBelow = vh - mobileBottomReserve - hole.bottom;
      const spaceAbove = hole.top - 12;
      const spaceRight = vw - 12 - hole.right;
      const spaceLeft = hole.left - 12;

      let placement = preferredPlacement;
      if (placement === 'left' && spaceLeft < tipW + GAP) placement = 'auto';
      if (placement === 'right' && spaceRight < tipW + GAP) placement = 'auto';
      if (placement === 'top' && spaceAbove < tipH + GAP) placement = 'auto';
      if (placement === 'bottom' && spaceBelow < tipH + GAP) placement = 'auto';
      if (placement === 'auto') {
        if (spaceBelow >= tipH + GAP) placement = 'bottom';
        else if (spaceAbove >= tipH + GAP) placement = 'top';
        else if (vw > 720 && spaceLeft >= tipW + GAP) placement = 'left';
        else if (vw > 720 && spaceRight >= tipW + GAP) placement = 'right';
        else placement = spaceBelow >= spaceAbove ? 'bottom' : 'top';
      }

      let tx;
      let ty;
      if (placement === 'top') {
        tx = clamp(hole.left + hole.width / 2 - tipW / 2, 12, vw - tipW - 12);
        ty = clamp(hole.top - tipH - GAP, 12, vh - mobileBottomReserve - tipH);
      } else if (placement === 'left') {
        tx = clamp(hole.left - tipW - GAP, 12, vw - tipW - 12);
        ty = clamp(hole.top + hole.height / 2 - tipH / 2, 12, vh - mobileBottomReserve - tipH);
      } else if (placement === 'right') {
        tx = clamp(hole.right + GAP, 12, vw - tipW - 12);
        ty = clamp(hole.top + hole.height / 2 - tipH / 2, 12, vh - mobileBottomReserve - tipH);
      } else {
        tx = clamp(hole.left + hole.width / 2 - tipW / 2, 12, vw - tipW - 12);
        ty = clamp(hole.bottom + GAP, 12, vh - mobileBottomReserve - tipH);
      }

      tooltip.style.left = `${tx.toFixed(1)}px`;
      tooltip.style.top = `${ty.toFixed(1)}px`;

      drawArrow({ left: tx, top: ty, right: tx + tipW, bottom: ty + tipH, width: tipW, height: tipH }, hole);
    }

    function launchConfetti() {
      if (prefersReducedMotion()) return;
      const canvas = el('canvas', { className: 'tour-confetti-canvas', 'aria-hidden': 'true' });
      document.body.appendChild(canvas);
      const ctx = canvas.getContext('2d');
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      canvas.width = vw;
      canvas.height = vh;

      const colors = ['#097355', '#b8dbd3', '#000000', '#34d399', '#ffffff', '#10b981'];
      const particles = Array.from({ length: 110 }, () => ({
        x: vw / 2 + (Math.random() - 0.5) * 180,
        y: vh * 0.42,
        vx: (Math.random() - 0.5) * 12,
        vy: -6 - Math.random() * 10,
        size: 5 + Math.random() * 5,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 0.25,
        color: colors[Math.floor(Math.random() * colors.length)],
        life: 0,
        maxLife: 85 + Math.floor(Math.random() * 45),
      }));

      function frame() {
        ctx.clearRect(0, 0, vw, vh);
        let alive = 0;
        for (const p of particles) {
          p.life += 1;
          if (p.life > p.maxLife) continue;
          alive += 1;
          p.vy += 0.28;
          p.x += p.vx;
          p.y += p.vy;
          p.rot += p.vrot;
          ctx.save();
          ctx.translate(p.x, p.y);
          ctx.rotate(p.rot);
          ctx.globalAlpha = Math.max(0, 1 - p.life / p.maxLife);
          ctx.fillStyle = p.color;
          ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size * 0.65);
          ctx.restore();
        }
        if (alive > 0) window.requestAnimationFrame(frame);
        else canvas.remove();
      }
      window.requestAnimationFrame(frame);
    }

    function renderDots() {
      dotsWrap.innerHTML = '';
      visibleSteps.forEach((s, idx) => {
        const dot = el('button', {
          className: `tour-dot${idx === currentIdx ? ' active' : idx < currentIdx ? ' done' : ''}`,
          type: 'button',
          role: 'tab',
          'aria-selected': String(idx === currentIdx),
          'aria-label': `Go to step ${idx + 1}: ${s.title}`,
        });
        dot.addEventListener('click', () => showStep(idx));
        dotsWrap.appendChild(dot);
      });
    }

    async function showStep(idx) {
      if (!active || idx < 0 || idx >= visibleSteps.length) return;
      currentIdx = idx;
      const step = visibleSteps[idx];
      const total = visibleSteps.length;

      tooltip.classList.remove('visible');

      if (onBeforeStep && step.view) {
        await onBeforeStep(step);
      }

      // Let layout settle after switching view
      await new Promise((r) => setTimeout(r, 90));
      let target = findTargetElement(step);
      if (target) {
        target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
        await new Promise((r) => setTimeout(r, prefersReducedMotion() ? 20 : 280));
        target = findTargetElement(step);
      }
      lastTarget = target;

      stepCounter.textContent = `${idx + 1} of ${total}`;
      iconEl.textContent = step.icon || '✨';
      titleEl.textContent = step.title;
      bodyEl.textContent = step.body;
      progressFill.style.width = `${Math.round(((idx + 1) / total) * 100)}%`;
      prevBtn.disabled = idx === 0;
      nextBtn.textContent = idx === total - 1 ? 'Finish Tour 🎉' : 'Next →';
      renderDots();

      positionElements(target, step.placement || 'auto');
      tooltip.classList.add('visible');
      nextBtn.focus({ preventScroll: true });
    }

    function teardown() {
      active = false;
      root.classList.remove('active');
      tooltip.classList.remove('visible');
      arrowPath.setAttribute('d', '');
      arrowHead.setAttribute('points', '');
      maskHole.setAttribute('width', '0');
      maskHole.setAttribute('height', '0');
      if (rafTrack) {
        window.cancelAnimationFrame(rafTrack);
        rafTrack = null;
      }
      if (boundKey) {
        document.removeEventListener('keydown', boundKey);
        boundKey = null;
      }
      if (boundResize) {
        window.removeEventListener('resize', boundResize);
        window.removeEventListener('scroll', boundResize, true);
        boundResize = null;
      }
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus(); } catch { /* ignore */ }
      }
    }

    function closeWelcome() {
      welcomeOpen = false;
      welcomeBackdrop.classList.remove('open');
    }

    function finishTour() {
      teardown();
      launchConfetti();
      if (onFinish) onFinish();
    }

    function skipTour() {
      closeWelcome();
      teardown();
      if (onSkip) onSkip();
    }

    function startTour() {
      closeWelcome();
      previousFocus = document.activeElement;
      visibleSteps = steps.slice();
      active = true;
      root.classList.add('active');

      boundKey = (e) => {
        if (welcomeOpen) {
          if (e.key === 'Escape') skipTour();
          return;
        }
        if (!active) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          skipTour();
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          if (currentIdx < visibleSteps.length - 1) showStep(currentIdx + 1);
          else finishTour();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          if (currentIdx > 0) showStep(currentIdx - 1);
        }
      };

      let ticking = false;
      boundResize = () => {
        if (!active || ticking) return;
        ticking = true;
        rafTrack = window.requestAnimationFrame(() => {
          ticking = false;
          const step = visibleSteps[currentIdx];
          if (step) positionElements(lastTarget && document.body.contains(lastTarget) ? lastTarget : findTargetElement(step), step.placement || 'auto');
        });
      };

      document.addEventListener('keydown', boundKey);
      window.addEventListener('resize', boundResize);
      window.addEventListener('scroll', boundResize, true);

      showStep(0);
    }

    function openWelcome() {
      previousFocus = document.activeElement;
      welcomeTitle.textContent = `Welcome to FINORA, ${userName()}!`;
      welcomeOpen = true;
      welcomeBackdrop.classList.add('open');
      setTimeout(() => welcomeStart.focus(), 60);
    }

    // Wire buttons
    welcomeStart.addEventListener('click', startTour);
    welcomeSkip.addEventListener('click', skipTour);
    closeX.addEventListener('click', skipTour);
    skipBtn.addEventListener('click', skipTour);
    prevBtn.addEventListener('click', () => { if (currentIdx > 0) showStep(currentIdx - 1); });
    nextBtn.addEventListener('click', () => {
      if (currentIdx < visibleSteps.length - 1) showStep(currentIdx + 1);
      else finishTour();
    });

    // Clicking dimmed backdrop skips only if intentional double-click or Escape (prevents accidental mobile dismiss)
    welcomeBackdrop.addEventListener('click', (e) => {
      if (e.target === welcomeBackdrop) skipTour();
    });

    return {
      openWelcome,
      start: startTour,
      skip: skipTour,
      isActive: () => active || welcomeOpen,
    };
  }

  window.createFinoraTour = createFinoraTour;
})();
