import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { motion, useMotionValue, useSpring, useTransform, useScroll } from 'framer-motion';
import { ArrowRight, Search, Sparkles, RotateCcw, TrendingUp, ShieldCheck } from 'lucide-react';
import { productService } from '../../services/services';
import { useAuth } from '../../contexts/AuthContext';

const HEADLINES = [
  'Your old phone becomes someone\'s new phone.',
  'That jacket you never wore? It\'s someone\'s favorite.',
  'Give every item a second life.',
  'Resell. Reuse. Repeat.',
];

function useTrendingProducts(limit = 4) {
  const [products, setProducts] = useState([]);
  useEffect(() => {
    let cancelled = false;
    productService
      .list({ limit, sort: 'popular' })
      .then((res) => {
        if (!cancelled) setProducts(res.data?.items || []);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [limit]);
  return products;
}

function HeroBadge({ children }) {
  return (
    <motion.span
      initial={{ opacity: 0, scale: 0.8, y: 10 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ delay: 0.1, duration: 0.5, ease: 'easeOut' }}
      className="inline-flex items-center gap-2 rounded-full border border-white/60 bg-white/70 px-4 py-1.5 text-sm font-medium text-slate-700 backdrop-blur-xl shadow-sm dark:border-white/10 dark:bg-white/5 dark:text-slate-200"
    >
      <RotateCcw className="w-4 h-4 text-brand-600 animate-spin-slow" />
      {children}
    </motion.span>
  );
}

function AnimatedHeadline({ onComplete }) {
  const [lineIndex, setLineIndex] = useState(0);
  const [isAnimating, setIsAnimating] = useState(true);
  const [showCursor, setShowCursor] = useState(true);

  useEffect(() => {
    const interval = setInterval(() => {
      setIsAnimating(true);
      setShowCursor(true);
      setTimeout(() => {
        setLineIndex((prev) => (prev + 1) % HEADLINES.length);
        setIsAnimating(false);
      }, 2800);
    }, 3500);

    const cursorBlink = setInterval(() => {
      setShowCursor((prev) => !prev);
    }, 530);

    return () => {
      clearInterval(interval);
      clearInterval(cursorBlink);
    };
  }, []);

  return (
    <h1 className="font-display font-extrabold tracking-tight leading-[1.04] text-slate-900 text-[clamp(2.5rem,7vw,5.5rem)]">
      <motion.span
        key={lineIndex}
        className="block overflow-hidden pb-1"
        initial={{ opacity: 0, y: '110%' }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: '-110%' }}
        transition={{
          duration: isAnimating ? 0.6 : 0.4,
          ease: [0.22, 1, 0.36, 1],
        }}
      >
        {HEADLINES[lineIndex].split(' ').map((word, i) => (
          <motion.span
            key={i}
            className="inline-block mr-[0.24em] last:mr-0"
            initial={{ opacity: 0, y: '100%' }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.08 + i * 0.05, duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
          >
            {word}
          </motion.span>
        ))}
        {showCursor && !isAnimating && <span className="inline-block ml-1 animate-pulse">|</span>}
      </motion.span>
    </h1>
  );
}

function FloatingCard({ product, index, total }) {
  const [img] = useState(
    product.images?.find((i) => i.isPrimary)?.url ||
    product.images?.[0]?.url ||
    'data:image/svg+xml;charset=UTF-8,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'300\' height=\'300\' viewBox=\'0 0 300 300\'%3E%3Crect width=\'300\' height=\'300\' fill=\'%23e2e8f0\'/%3E%3C/svg%3E'
  );

  const delay = index * (6 / total);
  const xAmplitude = 30 + index * 12;
  const yAmplitude = 20 + index * 8;

  return (
    <motion.div
      className="absolute hidden lg:block w-[160px]"
      initial={{ opacity: 0, scale: 0.6, y: 60 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={{ delay: 0.3 + delay * 0.5, type: 'spring', stiffness: 80, damping: 12 }}
      style={{
        top: `${15 + (index % 2) * 55}%`,
        left: index < 2 ? '3%' : 'auto',
        right: index >= 2 ? '3%' : 'auto',
        zIndex: 10,
      }}
    >
      <motion.div
        animate={{
          x: [0, xAmplitude, -xAmplitude * 0.6, xAmplitude * 0.4, 0],
          y: [0, -yAmplitude, yAmplitude * 0.5, -yAmplitude * 0.3, 0],
          rotate: [-3, 1, -1.5, 0.5, -3],
        }}
        transition={{
          duration: 12 + index * 2,
          repeat: Infinity,
          ease: 'easeInOut',
          delay: delay,
        }}
        whileHover={{ scale: 1.08, zIndex: 30 }}
        className="group cursor-pointer rounded-2xl border border-white/70 bg-white/75 shadow-[0_20px_50px_-15px_rgba(15,23,42,0.25)] backdrop-blur-xl will-change-transform"
      >
        <div className="relative aspect-square overflow-hidden rounded-t-2xl bg-slate-100">
          <img
            src={img}
            alt={product.title}
            loading="lazy"
            className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-110"
            onError={(e) => {
              e.target.onerror = null;
              e.target.src = "data:image/svg+xml;charset=UTF-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='300' viewBox='0 0 300 300'%3E%3Crect width='300' height='300' fill='%23e2e8f0'/%3E%3C/svg%3E";
            }}
          />
          {product.condition && (
            <span className="absolute left-2 top-2 rounded-full bg-white/90 px-2 py-0.5 text-[10px] font-semibold capitalize text-brand-700 backdrop-blur">
              {product.condition.replace('-', ' ')}
            </span>
          )}
        </div>
        <div className="p-2.5">
          <p className="truncate text-[11px] font-medium text-slate-600">{product.title}</p>
          <p className="font-display text-base font-bold text-slate-900">₹{Number(product.price).toLocaleString()}</p>
        </div>
      </motion.div>
    </motion.div>
  );
}

function TrustPill({ icon: Icon, label, value, delay }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.9 + delay, duration: 0.5, ease: 'easeOut' }}
      className="flex flex-col items-center gap-1 text-center"
    >
      <div className="w-10 h-10 rounded-xl bg-white/70 border border-white/60 grid place-items-center backdrop-blur-xl shadow-sm">
        <Icon className="w-5 h-5 text-brand-600" />
      </div>
      <span className="font-display font-bold text-slate-900 text-lg">{value}</span>
      <span className="text-xs text-slate-500 max-w-[100px]">{label}</span>
    </motion.div>
  );
}

export default function Hero() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const sectionRef = useRef(null);
  const trending = useTrendingProducts();
  const [query, setQuery] = useState('');

  const handleSearch = (e) => {
    e.preventDefault();
    if (query.trim()) navigate(`/marketplace?q=${encodeURIComponent(query.trim())}`);
  };

  const mx = useMotionValue(0);
  const my = useMotionValue(0);
  const sx = useSpring(mx, { stiffness: 30, damping: 15 });
  const sy = useSpring(my, { stiffness: 30, damping: 15 });

  // Parallax motion values derived from the pointer springs.
  // Hoisted unconditionally to the top of the component (before any
  // conditionals/early returns) to satisfy the Rules of Hooks.
  const parallaxX = useTransform(sx, (v) => v * 20);
  const parallaxY = useTransform(sy, (v) => v * 15);

  const handleMouseMove = (e) => {
    const rect = sectionRef.current?.getBoundingClientRect();
    if (!rect) return;
    mx.set((e.clientX - rect.left) / rect.width - 0.5);
    my.set((e.clientY - rect.top) / rect.height - 0.5);
  };

  const { scrollYProgress } = useScroll({
    target: sectionRef,
    offset: ['start start', 'end start'],
  });
  const contentY = useTransform(scrollYProgress, [0, 1], [0, 100]);
  const contentOpacity = useTransform(scrollYProgress, [0, 0.8], [1, 0]);

  return (
    <section
      ref={sectionRef}
      onMouseMove={handleMouseMove}
      className="relative flex min-h-[100svh] w-full items-center justify-center overflow-hidden"
    >
      {/* Subtle atmospheric backdrop - single mesh gradient */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div className="absolute inset-0 bg-mesh-gradient opacity-40" />
        <div className="absolute inset-0 bg-gradient-to-b from-white via-white/60 to-transparent dark:from-transparent dark:via-transparent dark:to-transparent" />
      </div>

      {/* Floating trending cards - subtle parallax */}
      {trending.length > 0 && (
        <motion.div
          style={{ x: parallaxX, y: parallaxY }}
          className="will-change-transform"
        >
          {trending.slice(0, 4).map((p, i) => (
            <FloatingCard key={p._id} product={p} index={i} total={4} />
          ))}
        </motion.div>
      )}

      {/* Center content */}
      <motion.div
        style={{ y: contentY, opacity: contentOpacity }}
        className="relative z-20 mx-auto flex max-w-4xl flex-col items-center px-4 pt-20 pb-16 text-center"
      >
        {/* Badge */}
        <HeroBadge>AI-powered circular marketplace</HeroBadge>

        {/* Headline */}
        <AnimatedHeadline />

        {/* Subheadline */}
        <motion.p
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.6, duration: 0.6, ease: 'easeOut' }}
          className="mt-6 max-w-xl text-balance text-lg text-slate-500 md:text-xl"
        >
          List in seconds with AI pricing. Buy with confidence from verified sellers.
          Every transaction protected.
        </motion.p>

        {/* CTAs */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.75, duration: 0.5, ease: 'easeOut' }}
          className="mt-10 flex flex-col items-center gap-4 sm:flex-row"
        >
          <Link
            to="/marketplace"
            className="group relative inline-flex items-center gap-2 overflow-hidden rounded-full bg-slate-900 px-8 py-3.5 text-sm font-semibold text-white shadow-[0_16px_40px_-10px_rgba(15,23,42,0.4)] transition-all duration-300 hover:-translate-y-0.5 hover:shadow-[0_20px_50px_-10px_rgba(79,74,240,0.5)] active:scale-95"
          >
            <span className="absolute inset-0 -translate-x-full bg-gradient-to-r from-brand-600 via-violet-500 to-accent-500 transition-transform duration-500 ease-out group-hover:translate-x-0" />
            <span className="relative">Explore Marketplace</span>
            <ArrowRight className="relative h-4 w-4 transition-transform duration-300 group-hover:translate-x-1" />
          </Link>

          {user?.role === 'buyer' ? (
            <Link
              to="/marketplace?sort=popular"
              className="inline-flex items-center gap-2 rounded-full border border-slate-200/80 bg-white/70 px-8 py-3.5 text-sm font-semibold text-slate-800 backdrop-blur-xl transition-all duration-300 hover:-translate-y-0.5 hover:border-brand-300 hover:bg-white hover:shadow-[0_16px_40px_-14px_rgba(102,113,248,0.4)] active:scale-95"
            >
              Trending Now
              <TrendingUp className="h-4 w-4" />
            </Link>
          ) : (
            <Link
              to="/sell"
              className="inline-flex items-center gap-2 rounded-full border border-slate-200/80 bg-white/70 px-8 py-3.5 text-sm font-semibold text-slate-800 backdrop-blur-xl transition-all duration-300 hover:-translate-y-0.5 hover:border-brand-300 hover:bg-white hover:shadow-[0_16px_40px_-14px_rgba(102,113,248,0.4)] active:scale-95"
            >
              <Sparkles className="h-4 w-4" />
              Start Selling
            </Link>
          )}
        </motion.div>

        {/* Search */}
        <motion.form
          onSubmit={handleSearch}
          initial={{ opacity: 0, y: 20, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ delay: 0.9, duration: 0.6, ease: 'easeOut' }}
          className="mt-10 w-full max-w-2xl"
        >
          <div className="group relative flex items-center rounded-full border border-white/70 bg-white/80 p-1.5 shadow-soft-lg backdrop-blur-xl transition-all duration-250 focus-within:border-brand-300 focus-within:shadow-glow dark:border-white/10 dark:bg-white/5">
            <Search className="ml-4 h-5 w-5 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search for anything…"
              aria-label="Search marketplace"
              className="min-w-0 flex-1 bg-transparent px-3 py-3 text-base text-slate-800 outline-none placeholder:text-slate-400 dark:text-slate-100"
            />
            <button
              type="submit"
              className="relative inline-flex items-center gap-2 overflow-hidden rounded-full bg-slate-900 px-6 py-2.5 text-sm font-semibold text-white shadow-sm transition-all duration-200 hover:shadow-md active:scale-95"
            >
              <span className="absolute inset-0 -translate-x-full bg-gradient-to-r from-brand-600 via-violet-500 to-accent-500 transition-transform duration-400 ease-out group-hover:translate-x-0" />
              <span className="relative">Search</span>
              <ArrowRight className="relative h-4 w-4 transition-transform duration-300 group-hover:translate-x-1" />
            </button>
          </div>
        </motion.form>

        {/* Trust indicators - more prominent */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 1.1, duration: 0.7 }}
          className="mt-14 flex flex-wrap items-center justify-center gap-8 text-sm"
        >
          <TrustPill icon={ShieldCheck} label="Verified sellers only" value="100%" delay={0} />
          <div className="h-8 w-px bg-slate-200 dark:bg-white/10" />
          <TrustPill icon={TrendingUp} label="AI price accuracy" value="±5%" delay={0.08} />
          <div className="h-8 w-px bg-slate-200 dark:bg-white/10" />
          <TrustPill icon={Sparkles} label="Items relisted daily" value="500+" delay={0.16} />
        </motion.div>
      </motion.div>

      {/* Scroll indicator */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 1.4, duration: 0.5 }}
        className="absolute bottom-6 left-1/2 z-20 -translate-x-1/2"
      >
        <motion.div
          animate={{ y: [0, 10, 0] }}
          transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
          className="flex flex-col items-center gap-1.5 text-slate-400"
        >
          <span className="text-[10px] font-medium uppercase tracking-widest">Scroll to explore</span>
          <motion.div className="w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse" />
        </motion.div>
      </motion.div>
    </section>
  );
}