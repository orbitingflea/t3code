package com.margelo.nitro.app.t3uikit

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import android.view.accessibility.AccessibilityEvent
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.view.animation.PathInterpolator
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat.AccessibilityActionCompat
import androidx.dynamicanimation.animation.FloatValueHolder
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.core.callSync
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.util.WeakHashMap
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

class HybridSwipeActionsView
private constructor(
  private val hostView: SwipeActionsHostView,
  override val nativeState: ViewState,
) : HybridSwipeActionsViewSpec(), NativeView, ViewOperations by nativeState {
  override var actions: Array<SwipeAction> = emptyArray()
    set(value) {
      field = value
      hostView.setStaticActions(value)
    }

  override var hasActions: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.hasActions = value
    }

  override var compact: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      hostView.compact = value
    }

  override var actionsBackground: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.actionsBackgroundColor = parseCssColor(value)
    }

  override var labelColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.labelTextColor = parseCssColor(value) ?: 0xFF71717A.toInt()
    }

  override var resetKey: String = ""
    set(value) {
      if (field == value) return
      field = value
      hostView.resetSnap()
    }

  override fun close() {
    hostView.closeAnimated()
  }

  override fun setActionProvider(provider: Callback<() -> Array<SwipeAction>>?) {
    hostView.actionProvider = provider
  }

  override fun setOnAction(listener: Callback<(id: String) -> Unit>?) {
    hostView.onAction = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridSwipeActionsViewSpec.Companion {
    override fun constructor(): HybridSwipeActionsView {
      val host = SwipeActionsHostView(AndroidHost.context)
      return HybridSwipeActionsView(host, ViewState(host))
    }
  }
}

// Android's list swipe, like Gmail: the row rounds into a card and follows the finger, and a pill
// in the action's color stretches into the space it leaves, its icon centered. Left runs the first action, right the second. Past the threshold
// (or flung) the row flies off and the action runs; short of it, the row springs back. An action
// with a menu springs back and opens its menu instead, like Gmail's snooze.
private class SwipeActionsHostView(context: Context) : NitroViewGroup(context) {
  private val density = resources.displayMetrics.density
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private val minFlingVelocity = ViewConfiguration.get(context).scaledMinimumFlingVelocity

  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val glyphPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    textAlign = Paint.Align.CENTER
    typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
  }
  private val icons = HashMap<String, Drawable?>()

  private var resolvedActions: Array<SwipeAction> = emptyArray()
  private var actionsLoaded = false
  var hasActions: Boolean = false
  var compact: Boolean = false
  var actionsBackgroundColor: Int? = null
  var labelTextColor: Int = 0xFF71717A.toInt()
  var actionProvider: Callback<() -> Array<SwipeAction>>? = null
    set(value) {
      field = value
      actionsLoaded = false
    }
  var onAction: Callback<(id: String) -> Unit>? = null

  /** The children's horizontal shift: negative reveals the right edge (first action). */
  private var offsetPx = 0f
  private var armed = false
  private var dragging = false
  private var downX = 0f
  private var downY = 0f
  private var velocityTracker: VelocityTracker? = null
  private var springAnim: SpringAnimation? = null
  private var flyAnim: ValueAnimator? = null
  private var iconScale = 1f
  private val pillPath = Path()
  private val pillRect = RectF()
  private var cornerPx = 0f
  private val rowOutline = object : ViewOutlineProvider() {
    override fun getOutline(view: View, outline: Outline) {
      outline.setRoundRect(0, 0, view.width, view.height, cornerPx)
    }
  }
  private var iconAnim: ValueAnimator? = null

  private val thresholdPx get() = max(96f * density, width * 0.4f)
  // A lazy provider only swipes while the row says it has actions: a row that cannot swipe keeps
  // its provider mounted, and asking it on every drag would call into JavaScript for nothing.
  private val swipeEnabled get() =
    if (actionProvider != null) hasActions else hasActions || resolvedActions.isNotEmpty()

  fun setStaticActions(next: Array<SwipeAction>) {
    resolvedActions = next
    actionsLoaded = true
    if (next.isEmpty() && actionProvider == null) resetSnap()
  }

  // A new swipe asks again so time-based entries (snooze times) are current; its drag reuses them.
  private fun refreshLazyActions() {
    if (actionProvider != null && offsetPx == 0f && !dragging) actionsLoaded = false
  }

  private fun ensureActionsLoaded() {
    if (actionsLoaded && resolvedActions.isNotEmpty()) return
    val provider = actionProvider ?: return
    val provided = runCatching { provider.callSync() }.getOrNull() ?: return
    resolvedActions = provided
    actionsLoaded = true
  }

  /** The action a swipe in this direction runs: left the first, right the second. */
  private fun actionFor(offset: Float): SwipeAction? =
    if (offset < 0f) resolvedActions.getOrNull(0) else if (offset > 0f) resolvedActions.getOrNull(1) else null

  fun resetSnap() {
    gone = false
    // GapClose outlives this view if RecyclerView reuses it for another row during the update.
    gapClose = null
    springAnim?.cancel()
    springAnim = null
    flyAnim?.cancel()
    flyAnim = null
    armed = false
    dragging = false
    actionsLoaded = actionProvider == null
    setOffset(0f)
  }

  fun closeAnimated() {
    armed = false
    flyAnim?.cancel()
    gone = false
    gapClose?.finish()
    gapClose = null
    animateOffsetTo(0f)
  }

  private var gapClose: GapClose? = null
  /** The row went off the edge; its pill stays hidden while the list takes it away. */
  private var gone = false

  // Animates the list's post-removal relayout from each neighbor's prior position to its new one,
  // covering rows below sliding up, rows above sliding down when clamped at the bottom, or both.
  private class GapClose(
    private val list: ViewGroup,
    private val cell: View,
    private val host: SwipeActionsHostView,
  ) : View.OnLayoutChangeListener, ViewTreeObserver.OnPreDrawListener {
    private class TrackedRow(val view: View, var oldTop: Int, var lastTop: Int, var offset: Float)
    private class InsertedRow(val view: View, val targetAlpha: Float)

    private val beforeTops = HashMap<View, Int>()
    private val animated = ArrayList<TrackedRow>()
    private val inserted = ArrayList<InsertedRow>()
    private var animating = false
    private var finished = false
    private var progress = 0f
    private var slide: ValueAnimator? = null
    private var fade: ValueAnimator? = null

    private val listDetach = object : View.OnAttachStateChangeListener {
      override fun onViewAttachedToWindow(v: View) = Unit
      override fun onViewDetachedFromWindow(v: View) = finish()
    }

    private val rowDetach = object : View.OnAttachStateChangeListener {
      override fun onViewAttachedToWindow(v: View) = Unit
      override fun onViewDetachedFromWindow(v: View) {
        v.translationY = 0f
        for (i in inserted.lastIndex downTo 0) {
          val entry = inserted[i]
          if (entry.view === v) {
            v.alpha = entry.targetAlpha
            inserted.removeAt(i)
          }
        }
        v.removeOnAttachStateChangeListener(this)
        animated.removeAll { it.view === v }
        if (animated.isEmpty()) {
          if (inserted.isEmpty()) finish() else slide?.cancel()
        }
      }
    }

    private val giveUp = Runnable {
      if (!animating && host.gapClose === this) {
        host.closeAnimated()
      } else {
        finish()
      }
    }

    init {
      captureBefore()
      list.addOnAttachStateChangeListener(listDetach)
      list.addOnLayoutChangeListener(this)
      list.viewTreeObserver.addOnPreDrawListener(this)
      list.postDelayed(giveUp, GAP_GIVE_UP_MS)
    }

    private fun captureBefore() {
      beforeTops.clear()
      for (i in 0 until list.childCount) {
        val row = list.getChildAt(i)
        if (row !== cell) beforeTops[row] = row.top + row.translationY.roundToInt()
      }
    }

    override fun onPreDraw(): Boolean {
      if (finished || animating) return true
      if (cell.parent !== list) {
        finish()
      } else {
        captureBefore()
      }
      return true
    }

    override fun onLayoutChange(
      v: View,
      left: Int,
      top: Int,
      right: Int,
      bottom: Int,
      oldLeft: Int,
      oldTop: Int,
      oldRight: Int,
      oldBottom: Int,
    ) {
      if (finished) return
      if (animating) {
        reconcileLayout()
        return
      }
      if (cell.parent === list && host.gapClose === this) {
        captureBefore()
        return
      }
      startFlip()
    }

    private fun startFlip() {
      animating = true
      list.removeCallbacks(giveUp)
      if (list.viewTreeObserver.isAlive) list.viewTreeObserver.removeOnPreDrawListener(this)
      val previous = activeGapCloses[list]
      val carriedHidden =
        if (previous != null && previous.slide != null) {
          previous.inserted.associate { it.view to it.targetAlpha }
        } else {
          emptyMap()
        }
      previous?.finish()
      activeGapCloses[list] = this

      var topMost: View? = null
      var topOffset = 0f
      var bottomMost: View? = null
      var bottomOffset = 0f
      val entered = ArrayList<View>()

      for (i in 0 until list.childCount) {
        val row = list.getChildAt(i)
        val carriedAlpha = carriedHidden[row]
        if (carriedAlpha != null) {
          inserted += InsertedRow(row, carriedAlpha)
          continue
        }
        val oldTop = beforeTops[row]
        if (oldTop != null) {
          val offset = (oldTop - row.top).toFloat()
          if (offset != 0f) animated += TrackedRow(row, oldTop, row.top, offset)
          if (topMost == null || row.top < topMost.top) {
            topMost = row
            topOffset = offset
          }
          if (bottomMost == null || row.bottom > bottomMost.bottom) {
            bottomMost = row
            bottomOffset = offset
          }
        } else {
          entered += row
        }
      }
      beforeTops.clear()

      val topEdge = topMost?.top
      val bottomEdge = bottomMost?.bottom
      for (row in entered) {
        val offset = when {
          topEdge != null && topOffset < 0f && row.top < topEdge -> topOffset
          bottomEdge != null && bottomOffset > 0f && row.top >= bottomEdge -> bottomOffset
          else -> 0f
        }
        if (offset != 0f) {
          animated += TrackedRow(row, row.top + offset.toInt(), row.top, offset)
        } else {
          inserted += InsertedRow(row, row.alpha)
        }
      }

      if (animated.isEmpty()) {
        inserted.clear()
        finish()
        return
      }

      for (entry in animated) {
        entry.view.addOnAttachStateChangeListener(rowDetach)
        entry.view.translationY = entry.offset
      }
      for (entry in inserted) {
        entry.view.addOnAttachStateChangeListener(rowDetach)
        entry.view.alpha = 0f
      }

      val animator = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = GAP_CLOSE_MS
        interpolator = STANDARD_EASING
        addUpdateListener { apply(it.animatedValue as Float) }
        addListener(object : AnimatorListenerAdapter() {
          override fun onAnimationEnd(animation: Animator) = onSlideEnd()
        })
      }
      slide = animator
      animator.start()
    }

    private fun onSlideEnd() {
      if (finished || slide == null) return
      slide = null
      for (entry in animated) {
        entry.view.removeOnAttachStateChangeListener(rowDetach)
        entry.view.translationY = 0f
      }
      animated.clear()
      if (inserted.isEmpty()) {
        finish()
        return
      }
      val animator = ValueAnimator.ofFloat(0f, 1f).apply {
        duration = INSERT_FADE_MS
        interpolator = DecelerateInterpolator()
        addUpdateListener { applyFade(it.animatedValue as Float) }
        addListener(object : AnimatorListenerAdapter() {
          override fun onAnimationEnd(animation: Animator) = finish()
        })
      }
      fade = animator
      animator.start()
    }

    private fun applyFade(alpha: Float) {
      for (i in inserted.lastIndex downTo 0) {
        val entry = inserted[i]
        if (entry.view.parent !== list) {
          entry.view.alpha = entry.targetAlpha
          entry.view.removeOnAttachStateChangeListener(rowDetach)
          inserted.removeAt(i)
        } else {
          entry.view.alpha = entry.targetAlpha * alpha
        }
      }
      if (inserted.isEmpty()) finish()
    }

    private fun reconcileLayout() {
      if (slide == null) return
      val remaining = 1f - progress
      for (i in animated.lastIndex downTo 0) {
        val entry = animated[i]
        if (entry.view.parent !== list) {
          entry.view.translationY = 0f
          entry.view.removeOnAttachStateChangeListener(rowDetach)
          animated.removeAt(i)
        } else {
          entry.lastTop = entry.view.top
          entry.offset = (entry.oldTop - entry.view.top).toFloat()
          entry.view.translationY = entry.offset * remaining
        }
      }
      if (animated.isEmpty()) {
        if (inserted.isEmpty()) finish() else slide?.cancel()
      }
    }

    private fun apply(nextProgress: Float) {
      progress = nextProgress
      val remaining = 1f - progress
      for (i in animated.lastIndex downTo 0) {
        val entry = animated[i]
        if (entry.view.parent !== list) {
          entry.view.translationY = 0f
          entry.view.removeOnAttachStateChangeListener(rowDetach)
          animated.removeAt(i)
        } else {
          val scrollDy = entry.view.top - entry.lastTop
          if (scrollDy != 0) {
            entry.oldTop += scrollDy
            entry.lastTop = entry.view.top
          }
          entry.view.translationY = entry.offset * remaining
        }
      }
      if (animated.isEmpty()) {
        if (inserted.isEmpty()) finish() else slide?.cancel()
      }
    }

    fun finish() {
      if (finished) return
      finished = true
      list.removeCallbacks(giveUp)
      list.removeOnLayoutChangeListener(this)
      list.removeOnAttachStateChangeListener(listDetach)
      if (list.viewTreeObserver.isAlive) list.viewTreeObserver.removeOnPreDrawListener(this)
      slide?.cancel()
      slide = null
      fade?.cancel()
      fade = null
      for (entry in animated) {
        entry.view.removeOnAttachStateChangeListener(rowDetach)
        entry.view.translationY = 0f
      }
      animated.clear()
      for (entry in inserted) {
        entry.view.removeOnAttachStateChangeListener(rowDetach)
        entry.view.alpha = entry.targetAlpha
      }
      inserted.clear()
      beforeTops.clear()
      if (activeGapCloses[list] === this) activeGapCloses.remove(list)
      if (host.gapClose === this) host.gapClose = null
    }
  }

  private fun closeGap() {
    var cell: View = this
    var list = parent as? ViewGroup
    while (list != null && !list.javaClass.name.endsWith("RecyclerView")) {
      cell = list
      list = list.parent as? ViewGroup
    }
    if (list == null || !list.isAttachedToWindow) return
    gapClose?.finish()
    gapClose = GapClose(list, cell, this)
  }

  private fun setOffset(next: Float) {
    if (offsetPx == next) return
    offsetPx = next
    // The row lifts into a card as it leaves its place, and settles flat again on its way back.
    val corner = min(abs(next) * 0.5f, CARD_CORNER_DP * density)
    val cornersChanged = corner != cornerPx
    cornerPx = corner
    for (i in 0 until childCount) {
      val child = getChildAt(i)
      child.translationX = next
      if (corner > 0f && child.outlineProvider !== rowOutline) {
        child.outlineProvider = rowOutline
        child.clipToOutline = true
      } else if (corner == 0f && child.outlineProvider === rowOutline) {
        child.clipToOutline = false
        child.outlineProvider = ViewOutlineProvider.BACKGROUND
      }
      if (cornersChanged && corner > 0f) child.invalidateOutline()
    }
    invalidate()
  }

  private fun animateOffsetTo(target: Float) {
    springAnim?.cancel()
    if (abs(offsetPx - target) < 0.5f) {
      setOffset(target)
      return
    }
    val anim = SpringAnimation(FloatValueHolder(offsetPx)).apply {
      spring = SpringForce(target).apply {
        stiffness = SpringForce.STIFFNESS_MEDIUM
        dampingRatio = SpringForce.DAMPING_RATIO_NO_BOUNCY
      }
      addUpdateListener { _, value, _ -> setOffset(value) }
    }
    springAnim = anim
    anim.start()
  }

  // Off the edge it came from, keeping the finger's speed, then the action runs.
  private fun flyOff(direction: Float, velocity: Float, onEnd: () -> Unit) {
    springAnim?.cancel()
    val target = direction * width
    val distance = abs(target - offsetPx)
    val speed = max(abs(velocity), 2400f * density)
    val anim = ValueAnimator.ofFloat(offsetPx, target).apply {
      duration = (distance / speed * 1000f).toLong().coerceIn(120L, 260L)
      interpolator = DecelerateInterpolator()
      addUpdateListener { setOffset(it.animatedValue as Float) }
      addListener(object : AnimatorListenerAdapter() {
        var cancelled = false
        override fun onAnimationCancel(animation: Animator) { cancelled = true }
        override fun onAnimationEnd(animation: Animator) { if (!cancelled) onEnd() }
      })
    }
    flyAnim = anim
    anim.start()
  }

  private fun setArmed(next: Boolean) {
    if (armed == next) return
    armed = next
    performHapticFeedback(
      when {
        Build.VERSION.SDK_INT < 34 -> HapticFeedbackConstants.CLOCK_TICK
        next -> HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE
        else -> HapticFeedbackConstants.GESTURE_THRESHOLD_DEACTIVATE
      },
    )
    iconAnim?.cancel()
    // Like Gmail's icon morph: armed, it settles smaller with a little give.
    iconAnim = ValueAnimator.ofFloat(iconScale, if (next) 0.8f else 1f).apply {
      duration = 220L
      interpolator = OvershootInterpolator(3f)
      addUpdateListener {
        iconScale = it.animatedValue as Float
        invalidate()
      }
      start()
    }
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    gapClose = null
    springAnim?.cancel()
    flyAnim?.cancel()
    iconAnim?.cancel()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val action = actionFor(offsetPx)
    if (action != null && abs(offsetPx) > 0.5f && !gone) drawBackdrop(canvas, action)
    super.dispatchDraw(canvas)
  }

  private fun drawBackdrop(canvas: Canvas, action: SwipeAction) {
    val gap = PILL_GAP_DP * density
    val edge = PILL_EDGE_DP * density
    val inset = PILL_INSET_DP * density
    val reveal = abs(offsetPx) - gap - edge
    if (reveal <= 0f) return
    val fromRight = offsetPx < 0f
    if (fromRight) {
      pillRect.set(width - edge - reveal, inset, width - edge, height - inset)
    } else {
      pillRect.set(edge, inset, edge + reveal, height - inset)
    }
    val radius = pillRect.height() / 2f
    pillPath.reset()
    pillPath.addRoundRect(pillRect, radius, radius, Path.Direction.CW)
    bgPaint.color = parseCssColor(action.fill) ?: 0xFF3F3F46.toInt()
    canvas.drawPath(pillPath, bgPaint)

    val iconColor = parseCssColor(action.iconColor) ?: Color.WHITE
    val glyph = (if (compact) 20f else 24f) * density * iconScale
    val cx = pillRect.centerX()
    val cy = pillRect.centerY()
    canvas.save()
    canvas.clipPath(pillPath)
    val icon = pierreIcon(action.systemImage)
    if (icon != null) {
      // Pierre drawables keep a 3-unit margin around their 24 grid (see T3Menu.iconParams).
      val half = (glyph + 2 * glyph * 3f / 24f) / 2f
      icon.setBounds((cx - half).toInt(), (cy - half).toInt(), (cx + half).toInt(), (cy + half).toInt())
      icon.setTint(iconColor)
      icon.draw(canvas)
    } else if (action.title.isNotEmpty()) {
      glyphPaint.color = iconColor
      glyphPaint.textSize = 15f * density * iconScale
      canvas.drawText(action.title.take(1).uppercase(), cx, cy - (glyphPaint.descent() + glyphPaint.ascent()) / 2f, glyphPaint)
    }
    canvas.restore()
  }

  private fun canSwipe(dx: Float): Boolean {
    ensureActionsLoaded()
    return actionFor(dx) != null
  }

  override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        refreshLazyActions()
        downX = event.x
        downY = event.y
        dragging = false
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        val dy = event.y - downY
        if (abs(dx) > touchSlop && abs(dx) > abs(dy) * 1.15f && canSwipe(dx)) {
          startDrag()
          return true
        }
      }
    }
    return false
  }

  private fun startDrag() {
    springAnim?.cancel()
    flyAnim?.cancel()
    dragging = true
    // The drag starts from the finger, not from where it crossed the slop.
    downX -= offsetPx
    parent?.requestDisallowInterceptTouchEvent(true)
    // The row's press ripple ends with the cancel this drag sends it; skip its fade like a list does.
    post { for (i in 0 until childCount) getChildAt(i).jumpDrawablesToCurrentState() }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!swipeEnabled) return false
    if (velocityTracker == null) velocityTracker = VelocityTracker.obtain()
    velocityTracker?.addMovement(event)
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        refreshLazyActions()
        downX = event.x
        downY = event.y
        dragging = false
        return true
      }
      MotionEvent.ACTION_MOVE -> {
        val dx = event.x - downX
        if (!dragging && abs(dx) > touchSlop && abs(dx) > abs(event.y - downY) && canSwipe(dx)) startDrag()
        if (dragging) {
          // A side with no action resists instead of revealing nothing.
          val next = if (actionFor(dx) == null) dx * 0.15f else dx
          setOffset(next.coerceIn(-width.toFloat(), width.toFloat()))
          setArmed(actionFor(offsetPx) != null && abs(offsetPx) >= thresholdPx)
          return true
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        parent?.requestDisallowInterceptTouchEvent(false)
        val vt = velocityTracker
        vt?.computeCurrentVelocity(1000)
        val vx = vt?.xVelocity ?: 0f
        vt?.recycle()
        velocityTracker = null
        if (!dragging) return false
        dragging = false
        val action = actionFor(offsetPx)
        val direction = if (offsetPx < 0f) -1f else 1f
        val flung = abs(vx) > minFlingVelocity * 4 && vx * direction > 0f && abs(offsetPx) > thresholdPx * 0.35f
        val commit = event.actionMasked == MotionEvent.ACTION_UP && action != null && (armed || flung)
        setArmed(false)
        if (!commit || action == null) {
          animateOffsetTo(0f)
        } else {
          run(action, direction, vx)
        }
        return true
      }
    }
    return dragging
  }

  private fun run(action: SwipeAction, direction: Float, velocity: Float) {
    if (action.menu.isNotEmpty()) {
      animateOffsetTo(0f)
      showMenu(action, if (direction < 0f) Gravity.END else Gravity.START)
    } else if (action.fullSwipe == "dismiss") {
      flyOff(direction, velocity) {
        gone = true
        invalidate()
        closeGap()
        onAction?.callAndForget(action.id)
      }
    } else {
      animateOffsetTo(0f)
      onAction?.callAndForget(action.id)
    }
  }

  private fun showMenu(action: SwipeAction, gravity: Int) {
    T3Menu.show(
      this,
      contextMenuSections(action.menu.toList()),
      title = action.menuTitle,
      gravity = gravity,
    ) { id -> onAction?.callAndForget(id) }
  }

  // Swiping is the shortcut; TalkBack reaches the same actions from the row's action list. It reads
  // that list from the view it focuses, the tappable row inside this one, not from this view.
  private val rowAccessibility = object : AccessibilityDelegateCompat() {
    override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfoCompat) {
      super.onInitializeAccessibilityNodeInfo(host, info)
      if (!swipeEnabled) return
      refreshLazyActions()
      ensureActionsLoaded()
      for ((id, action) in accessibilityActionIds.zip(resolvedActions)) {
        info.addAction(AccessibilityActionCompat(id, action.accessibilityLabel.ifEmpty { action.title }))
      }
    }

    override fun performAccessibilityAction(host: View, id: Int, args: Bundle?): Boolean {
      val action = resolvedActions.getOrNull(accessibilityActionIds.indexOf(id))
      if (action == null || !swipeEnabled) return super.performAccessibilityAction(host, id, args)
      if (action.menu.isNotEmpty()) showMenu(action, Gravity.END) else onAction?.callAndForget(action.id)
      return true
    }
  }

  private fun attachRowAccessibility() {
    fun tappable(view: View): View? {
      if (view.isClickable) return view
      if (view !is ViewGroup) return null
      return (0 until view.childCount).firstNotNullOfOrNull { tappable(view.getChildAt(it)) }
    }
    val row = (0 until childCount).firstNotNullOfOrNull { tappable(getChildAt(it)) } ?: return
    if (ViewCompat.getAccessibilityDelegate(row) !== rowAccessibility) {
      ViewCompat.setAccessibilityDelegate(row, rowAccessibility)
    }
  }

  // Both run only while an accessibility service is on, before it reads the row: when it walks the
  // tree, and when the row reports an event such as a finger exploring it.
  override fun addChildrenForAccessibility(outChildren: ArrayList<View>) {
    attachRowAccessibility()
    super.addChildrenForAccessibility(outChildren)
  }

  override fun onRequestSendAccessibilityEvent(child: View, event: AccessibilityEvent): Boolean {
    attachRowAccessibility()
    return super.onRequestSendAccessibilityEvent(child, event)
  }

  private companion object {
    val activeGapCloses = WeakHashMap<ViewGroup, GapClose>()
    // Custom actions need resource ids; one for each swipe direction.
    val accessibilityActionIds = listOf(
      androidx.core.R.id.accessibility_custom_action_0,
      androidx.core.R.id.accessibility_custom_action_1,
    )
    const val CARD_CORNER_DP = 16f
    const val PILL_GAP_DP = 6f
    const val PILL_EDGE_DP = 4f
    const val PILL_INSET_DP = 4f
    const val GAP_CLOSE_MS = 300L
    const val INSERT_FADE_MS = 120L
    const val GAP_GIVE_UP_MS = 4000L
    // Material's standard curve: it eases in, so the rows don't leap on the first frame.
    val STANDARD_EASING = PathInterpolator(0.2f, 0f, 0f, 1f)
  }

  private fun pierreIcon(systemImage: String): Drawable? {
    val name = T3Menu.menuIcon(systemImage) ?: return null
    return icons.getOrPut(name) {
      val id = resources.getIdentifier(name, "drawable", context.packageName)
      if (id == 0) null else resources.getDrawable(id, context.theme)?.mutate()
    }
  }
}

internal fun parseCssColor(raw: String?): Int? {
  if (raw.isNullOrBlank()) return null
  val text = raw.trim()
  return try {
    when {
      text.length == 9 && text.startsWith("#") ->
        Color.parseColor("#${text.substring(7, 9)}${text.substring(1, 7)}")
      text.length == 4 && text.startsWith("#") ->
        Color.parseColor("#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}")
      text.startsWith("#") -> Color.parseColor(text)
      text.startsWith("rgb", ignoreCase = true) -> {
        val inner = text.substringAfter("(").substringBefore(")").split(",")
        if (inner.size < 3) null
        else {
          val r = inner[0].trim().toDouble().toInt().coerceIn(0, 255)
          val g = inner[1].trim().toDouble().toInt().coerceIn(0, 255)
          val b = inner[2].trim().toDouble().toInt().coerceIn(0, 255)
          val a = if (inner.size >= 4) (inner[3].trim().toDouble() * 255.0).toInt().coerceIn(0, 255) else 255
          Color.argb(a, r, g, b)
        }
      }
      else -> Color.parseColor(text)
    }
  } catch (_: Throwable) {
    null
  }
}
