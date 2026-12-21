import { BackupDot, NavigationBadge, ProfileLink } from './NavigationIndicators';
import React, { useState, useEffect, useRef } from 'react';
import {
  Box,
  Flex,
  HStack,
  VStack,
  Link,
  Text,
  Container,
  useDisclosure,
  useTheme,
  Fade,
  IconButton,
} from '@chakra-ui/react';
import NextLink from 'next/link';
import { useRouter } from 'next/router';
import { useCopy } from '@/src/context/LanguageContext';
import { useThemeStyles, type ThemeStyles } from '@/src/hooks/useThemeStyles';
import { useDynamicBanner, type BannerSize } from '@/src/hooks/useDynamicBanner';
import { useAppTheme, useThemeReady } from '@/src/hooks/useMoodTheme';
import ThemeIcon from '@/src/components/ThemeIcon';
import { headerIconChipStyle } from '@/src/components/headerIconChip';
import QrScanFab from '@/src/components/QrScanFab';

/**
 * The imprint footer shows on every page EXCEPT the two open-chat pages: the
 * direct-message thread (`/contacts?id=…`) and the group chat (`/groups?id=…`).
 * On those the message composer sits at the bottom of the viewport and a legal
 * link beneath it reads as chat chrome, so it is dropped there only. The list
 * views for both routes carry no `id` and keep the footer, as does every other
 * page. Keyed on route + presence of `id` (not on whether the contact/group
 * actually resolves), so the decision is a pure function of the URL — testable
 * without mounting the router. `id` may be a string[] for a repeated query
 * param; any non-empty value counts as "a chat is addressed".
 */
export function shouldHideImprintFooter(
  pathname: string,
  id: string | string[] | undefined,
): boolean {
  const hasId = Array.isArray(id) ? id.length > 0 : Boolean(id);
  return hasId && (pathname === '/contacts' || pathname === '/groups');
}

type LayoutProps = {
  children: React.ReactNode;
};

// Keep measurement and worker completion local to the decoration. Neither
// event needs to reconcile the menu, tab bar, or the active page.
const HeaderDecoration = React.memo(function HeaderDecoration({ bannerDecorStyle }: Pick<ThemeStyles, 'bannerDecorStyle'>) {
  const { activeThemeDefinition } = useAppTheme();
  const hydrated = useThemeReady();
  const bannerRef = useRef<HTMLDivElement>(null);
  const [bannerSize, setBannerSize] = useState<BannerSize>();
  const dynamicBanner = useDynamicBanner(activeThemeDefinition, bannerSize);
  const activeBanner = dynamicBanner ?? bannerDecorStyle;
  const observeBanner = hydrated && dynamicBanner?.hasDynamicBanner;

  useEffect(() => {
    const el = bannerRef.current;
    if (!observeBanner || !el) return;

    // Measure immediately after hydration, then wait for resizing to settle
    // so dragging the window doesn't start a worker for every frame.
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setBannerSize(prev => prev?.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    let timer: number | undefined;
    const scheduleMeasure = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 150);
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleMeasure) : null;
    if (observer) observer.observe(el);
    else window.addEventListener('resize', scheduleMeasure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      window.clearTimeout(timer);
    };
  }, [observeBanner]);

  // Wait for the saved theme so a returning visitor never sees the default art.
  if (!hydrated || !activeBanner) return null;
  return (
    <Box
      ref={bannerRef}
      data-testid="nav-banner-decor"
      {...activeBanner.boxProps}
      {...(dynamicBanner?.hasDynamicBanner
        ? // Dynamic-banner theme: the watercolor is the FULL HEADER
          // background, not the small corner box the static themes use.
          // Override the corner-box geometry to cover the whole nav, and
          // composite with `mix-blend-mode: multiply` so the transparent
          // SVG (no paper of its own) multiplies straight onto the real
          // header background exactly once. The SVG is generated at this
          // box's measured size (Layout measures it here), so it fills
          // 1:1 with no stretch. Static-banner themes keep their corner
          // box untouched (they don't enter this branch).
          {
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            w: '100%',
            h: '100%',
            transform: 'none',
            sx: { mixBlendMode: 'multiply' },
          }
        : {})}
      style={{
        transition: 'background-image 0.3s ease-in-out',
        ...activeBanner.style,
        // Keep the previous artwork full-bleed until the new SVG arrives.
        ...(dynamicBanner?.hasDynamicBanner && { backgroundSize: 'cover', backgroundPosition: 'center' }),
      }}
    />
  );
});

export default function Layout({ children }: LayoutProps) {
  const router = useRouter();
  const copy = useCopy();
  const { isOpen, onToggle, onClose } = useDisclosure();
  const menuButton = useRef<HTMLButtonElement>(null);
  const { breakpoints } = useTheme();
  // The menu can disappear on resize or text zoom. Close its overlay too.
  useEffect(() => {
    const button = menuButton.current;
    if (!isOpen || !button) return;
    const observer = new ResizeObserver(() => {
      if (!button.getClientRects().length) onClose();
    });
    observer.observe(button);
    return () => observer.disconnect();
  }, [isOpen, onClose]);
  const touchNavigation = `(width < ${breakpoints.lg}) and (pointer: coarse) and (hover: none)`;
  const { navStyle, surfaceStyle, bannerDecorStyle, contentPanelStyle } = useThemeStyles();
  // Both conversation routes share a viewport shell and omit the imprint footer.
  const isGroupSettings = router.pathname === '/groups' && router.query.settings === '1';
  const isChat = !isGroupSettings && shouldHideImprintFooter(router.pathname, router.query.id);

  const layoutRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const layout = layoutRef.current;
    const viewport = window.visualViewport;
    if (!isChat || !layout || !viewport) return;

    // Ignore small changes from browser toolbars. Once the keyboard opens,
    // keep the bar out of the way through blur until the viewport recovers.
    const keyboardThresholdPx = 120;
    let keyboardOpen = false;
    const fitVisualViewport = () => {
      const active = document.activeElement;
      const typing = active instanceof HTMLTextAreaElement && mainRef.current?.contains(active) === true;
      const fitViewport = viewport.scale === 1 && viewport.height > 0;
      const keyboardSizedGap = window.innerHeight - viewport.height >= keyboardThresholdPx;
      keyboardOpen = fitViewport && keyboardSizedGap && (keyboardOpen || typing);
      if (keyboardOpen) layout.style.setProperty('--bottom-nav-display', 'none');
      else layout.style.removeProperty('--bottom-nav-display');

      if (fitViewport) {
        layout.style.setProperty('--chat-viewport', `${viewport.height}px`);
        layout.style.setProperty('--chat-top', `${viewport.offsetTop}px`);
        if (typing) active.scrollIntoView({ block: 'nearest' });
      } else {
        layout.style.removeProperty('--chat-viewport');
        layout.style.removeProperty('--chat-top');
      }
    };
    fitVisualViewport();
    viewport.addEventListener('resize', fitVisualViewport);
    viewport.addEventListener('scroll', fitVisualViewport);
    return () => {
      layout.style.removeProperty('--bottom-nav-display');
      viewport.removeEventListener('resize', fitVisualViewport);
      viewport.removeEventListener('scroll', fitVisualViewport);
      layout.style.removeProperty('--chat-viewport');
      layout.style.removeProperty('--chat-top');
    };
  }, [isChat]);

  const navItems = [
    { label: copy.layout.nav.contacts, href: '/contacts', domain: 'contacts' },
    { label: copy.layout.nav.groups, href: '/groups', domain: 'groups' },
  ] as const;

  return (
    // Flex column + a growing <main> pins the footer to the bottom of the
    // viewport even when the page content is short (sticky-footer pattern).
    <Box
      ref={layoutRef}
      minH={isChat ? 0 : '100vh'}
      h={isChat ? 'var(--chat-viewport, 100dvh)' : undefined}
      position={isChat ? { base: 'fixed', lg: 'static' } : undefined}
      top={isChat ? 'var(--chat-top, 0px)' : undefined}
      insetInline={isChat ? 0 : undefined}
      bg="appBg"
      display="flex"
      flexDirection="column"
      sx={{
        '--header-height': '4rem',
        [`@media ${touchNavigation}`]: {
          '--bottom-nav-display': 'flex',
          '--inline-scan-display': 'none',
          // In chats the bar already occupies space in the flex column.
          paddingBottom: isChat ? undefined : 'calc(4rem + env(safe-area-inset-bottom))',
        },
        '@media (max-height: 25em)': {
          '--header-height': '48px',
          '--chat-spacing': '4px',
          '--tab-padding': '2px',
        },
      }}
    >
      {/* Navigation Bar */}
      <Box
        as="nav"
        bg="surfaceBg"
        borderBottomWidth="1px"
        borderBottomColor="borderSubtle"
        flexShrink={0}
        position="sticky"
        top={0}
        zIndex={12}
        aria-label={copy.layout.mainNavigationLabel}
        onKeyDown={(event) => {
          if (isOpen && event.key === 'Escape') {
            onClose();
            menuButton.current?.focus();
          }
        }}
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onClose();
        }}
        {...navStyle}
      >
        {/* Header-row wrapper — the positioned ancestor the banner decor fills.
            Bounding the banner to THIS box (not the whole <nav>) keeps the
            dynamic-banner art on the header row only; when the mobile hamburger
            expands the <nav>, the banner no longer stretches down behind the
            menu (which then sits on the nav's own opaque surfaceBg). */}
        <Box position="relative" sx={{ containerType: 'inline-size' }}>
          <HeaderDecoration bannerDecorStyle={bannerDecorStyle} />
        <Container
          maxW="container.xl" position="relative" zIndex={1} px="min(1rem, 4vw)"
          sx={{
            // Container em units track enlarged header text. Keep the compact
            // controls on touch screens that already have bottom navigation.
            [`@media not all and ${touchNavigation}`]: {
              '@container (min-width: 26em)': {
                '--header-links': 'flex',
                '--header-menu': 'none',
              },
              '@container (min-width: 40em)': {
                '--header-profile': 'block',
                '--header-avatar': 'none',
              },
            },
          }}
        >
          <Flex minH="var(--header-height)" align="center" justify="space-between" gap={1}>
            <NextLink prefetch={false} href="/" passHref legacyBehavior>
              <Link _hover={{ textDecoration: 'none' }}>
                {/* The wordmark sits on the same permanently-filled chip as the
                    header symbols, so the whole bar reads as one set of controls
                    on the banner art. Opaque, so it fully occludes whatever the
                    banner generator put behind it (AC-A11Y-1's "regardless of
                    the banner content" holds by construction). The text is
                    textStrong, NOT brand.500: brand.500-on-surfaceMutedBg is
                    1.9-3.9:1 in 5 of 7 themes, while textStrong/surfaceMutedBg
                    is a contrast.ts gate pair (>= 4.5:1 in every theme). */}
                <Box
                  data-testid="nav-logo-chip"
                  display="inline-block"
                  bg="surfaceMutedBg"
                  px={2}
                  py={1}
                  borderRadius="md"
                >
                  <Text fontWeight="bold" fontSize="min(1.125rem, 9vw)" color="textStrong">
                    {copy.appName}
                  </Text>
                </Box>
              </Link>
            </NextLink>

            <Flex gap={2} align="center" minW={0}>
              <HStack spacing={2} display="var(--header-links, none)">
                <HStack as="ul" flexShrink={0} spacing={2} listStyleType="none">
                  {navItems.map((item) => {
                    const isActive = router.pathname === item.href;
                    return (
                      <Box as="li" key={item.href}>
                        <NextLink prefetch={false} href={item.href} passHref legacyBehavior>
                          <Link
                            aria-label={item.label}
                            {...headerIconChipStyle}
                            color={isActive ? 'brand.500' : 'textMuted'}
                            aria-current={isActive ? 'page' : undefined}
                          >
                            <ThemeIcon name={item.domain} size={20} aria-hidden />
                            <NavigationBadge domain={item.domain} placement="desktop" />
                          </Link>
                        </NextLink>
                      </Box>
                    );
                  })}
                </HStack>
                <NextLink prefetch={false} href="/info" passHref legacyBehavior>
                  <Link
                    aria-label={copy.layout.nav.info}
                    {...headerIconChipStyle}
                    color={router.pathname === '/info' ? 'brand.500' : 'textMuted'}
                    data-testid="header-info-link"
                  >
                    <ThemeIcon name="info" size={20} aria-hidden />
                  </Link>
                </NextLink>
                <NextLink prefetch={false} href="/settings" passHref legacyBehavior>
                  <Link
                    aria-label={copy.layout.nav.settings}
                    {...headerIconChipStyle}
                    color={router.pathname === '/settings' ? 'brand.500' : 'textMuted'}
                    data-testid="header-settings-link"
                  >
                    <ThemeIcon name="settings" size={20} aria-hidden />
                    <BackupDot placement="desktop" />
                  </Link>
                </NextLink>
              </HStack>
              <ProfileLink placement="desktop" />
              <ProfileLink placement="avatar" />
              <Box position="relative" display="var(--header-menu, block)">
                <IconButton
                  ref={menuButton}
                  onClick={(event) => {
                    // Safari does not focus a button on pointer activation.
                    event.currentTarget.focus();
                    onToggle();
                  }}
                  variant="unstyled"
                  {...headerIconChipStyle}
                  color="textMuted"
                  aria-label={copy.layout.mobileMenuLabel}
                  data-testid="mobile-menu-btn"
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? 'mobile-menu' : undefined}
                  minW="40px"
                  boxSize="clamp(40px, 2.5rem, 48px)"
                  icon={
                    <Text fontSize="xl" lineHeight="1">
                      {isOpen ? '✕' : '☰'}
                    </Text>
                  }
                />
                {!isOpen && <BackupDot placement="toggle" />}
              </Box>
            </Flex>
          </Flex>
          </Container>
        </Box>

        {/* Mobile nav dropdown — OVERLAY. Absolutely positioned just below the
            header so opening it floats OVER the page content instead of pushing
            it down; the content stays in place. Rendered outside the header
            wrapper on its own opaque surfaceBg + shadow, so the banner art never
            bleeds through the menu rows. A tap-scrim (a sibling of <nav>, below)
            dims the content and closes the menu on an outside tap. */}
        <Box
          position="absolute"
          top="100%"
          left={0}
          right={0}
          zIndex={1}
          // The absolute panel's containing block is the actual header row.
          // Let links scroll above the tabs, including when keyboard focus moves.
          maxH="calc(var(--chat-viewport, 100dvh) - 100% - 1px - env(safe-area-inset-bottom))"
          overflowY="auto"
          overscrollBehavior="contain"
          // Remove exiting links from keyboard navigation before Fade unmounts.
          ref={(panel) => { if (panel) panel.inert = !isOpen; }}
          pb={2}
        >
          <Fade
            in={isOpen}
            unmountOnExit
            transition={{ enter: { duration: 0.2 }, exit: { duration: 0.2 } }}
          >
            <Box
              bg="surfaceBg"
              borderBottomWidth="1px"
              borderBottomColor="borderSubtle"
              boxShadow="lg"
            >
              <Container maxW="container.xl">
            <VStack
              as="ul"
              listStyleType="none"
              spacing={0}
              pb={4}
              id="mobile-menu"
              data-testid="mobile-nav"
            >
              <Box w="100%" px={3} pb={3}>
                <ProfileLink placement="menu" onClose={onClose} />
              </Box>
              {navItems.map((item) => {
                const isActive = router.pathname === item.href;
                return (
                  <Box as="li" key={item.href} w="100%">
                    <NextLink prefetch={false} href={item.href} passHref legacyBehavior>
                      <Link
                        display="flex"
                        alignItems="center"
                        gap={2}
                        py={2}
                        px={3}
                        borderRadius="md"
                        fontWeight={isActive ? 'semibold' : 'normal'}
                        color={isActive ? 'brand.500' : 'textMuted'}
                        bg={isActive ? 'surfaceMutedBg' : 'transparent'}
                        _hover={{ bg: 'surfaceMutedBg', textDecoration: 'none' }}
                        aria-current={isActive ? 'page' : undefined}
                        onClick={onClose}
                      >
                        <ThemeIcon name={item.domain} size={20} aria-hidden />
                        {item.label}
                        <NavigationBadge domain={item.domain} placement="menu" />
                      </Link>
                    </NextLink>
                  </Box>
                );
              })}
              {/* Info + Settings also live in the dropdown so it lists every
                  destination, not only the two promoted to the bottom bar. */}
              <Box as="li" key="/info" w="100%">
                <NextLink prefetch={false} href="/info" passHref legacyBehavior>
                  <Link
                    display="flex"
                    alignItems="center"
                    gap={2}
                    py={2}
                    px={3}
                    borderRadius="md"
                    fontWeight={router.pathname === '/info' ? 'semibold' : 'normal'}
                    color={router.pathname === '/info' ? 'brand.500' : 'textMuted'}
                    bg={router.pathname === '/info' ? 'surfaceMutedBg' : 'transparent'}
                    _hover={{ bg: 'surfaceMutedBg', textDecoration: 'none' }}
                    aria-current={router.pathname === '/info' ? 'page' : undefined}
                    onClick={onClose}
                    data-testid="mobile-nav-info-link"
                  >
                    <ThemeIcon name="info" size={20} aria-hidden />
                    {copy.layout.nav.info}
                  </Link>
                </NextLink>
              </Box>
              <Box as="li" key="/settings" w="100%">
                <NextLink prefetch={false} href="/settings" passHref legacyBehavior>
                  <Link
                    display="flex"
                    alignItems="center"
                    gap={2}
                    py={2}
                    px={3}
                    borderRadius="md"
                    position="relative"
                    fontWeight={router.pathname === '/settings' ? 'semibold' : 'normal'}
                    color={router.pathname === '/settings' ? 'brand.500' : 'textMuted'}
                    bg={router.pathname === '/settings' ? 'surfaceMutedBg' : 'transparent'}
                    _hover={{ bg: 'surfaceMutedBg', textDecoration: 'none' }}
                    aria-current={router.pathname === '/settings' ? 'page' : undefined}
                    onClick={onClose}
                    data-testid="mobile-nav-settings-link"
                  >
                    <ThemeIcon name="settings" size={20} aria-hidden />
                    {copy.layout.nav.settings}
                    <BackupDot placement="menu" />
                  </Link>
                </NextLink>
              </Box>
            </VStack>
              </Container>
            </Box>
          </Fade>
        </Box>
      </Box>

      {/* Tap-scrim for the mobile nav overlay — a full-viewport backdrop that
          dims the page and closes the menu on an outside tap. Sits below the
          <nav> (zIndex 12, which carries the dropdown) so the header and menu
          stay interactive above it, and above the page content it covers. */}
      {/* Fade (not a bare `isOpen &&`) so the backdrop eases in AND out —
          `unmountOnExit` keeps it in the DOM through the fade-out before it
          leaves, matching the menu timing for a coordinated feel. */}
      <Fade in={isOpen} unmountOnExit transition={{ enter: { duration: 0.2 }, exit: { duration: 0.2 } }}>
        <Box
          position="fixed"
          inset={0}
          zIndex={11}
          bg="blackAlpha.500"
          onClick={onClose}
          data-testid="mobile-nav-scrim"
          aria-hidden
        />
      </Fade>

      {/* Main Content */}
      <Container
        ref={mainRef}
        maxW="container.xl"
        pt={isChat ? { base: 'var(--chat-spacing, 1rem)', lg: 8 } : 8}
        pb={isChat ? { base: 0, lg: 8 } : 8}
        as="main"
        flex="1"
        {...(contentPanelStyle ? undefined : surfaceStyle)}
        minH={0}
        overflowY={isChat ? 'auto' : undefined}
        // Size chat panels relative to the space left by the actual header and tabs.
        // The chat column starts at its end, so overflow scrolls up to the
        // contact details without pushing the composer below the viewport.
        overflowWrap="anywhere"
        sx={{
          containerType: isChat ? 'size' : undefined,
          // Text actions need room for translated labels to wrap. Keep square
          // icon buttons and the navigation's touch targets independent.
          '@media (max-width: 30em)': {
            '& .chakra-button:not([aria-label])': {
              maxWidth: '100%',
              whiteSpace: 'normal',
              overflowWrap: 'anywhere',
              height: 'auto',
              minHeight: '2.25em',
              py: '0.375em',
            },
          },
        }}
        display={isChat ? 'flex' : undefined}
        flexDirection="column-reverse"
      >
        <Box
          data-testid={contentPanelStyle ? 'content-panel' : undefined}
          {...contentPanelStyle}
          {...(contentPanelStyle ? surfaceStyle : undefined)}
          w={isChat ? 'full' : undefined}
          maxW={isChat ? { lg: '800px' } : undefined}
          alignSelf={isChat ? 'center' : undefined}
          display={isChat ? 'flex' : undefined}
          flexDirection="column"
          flex="1 0 auto"
        >
          {children}
        </Box>
      </Container>

      <Box
        as="nav"
        aria-label={copy.layout.mobileMenuLabel}
        display="var(--bottom-nav-display, none)"
        position={isChat ? 'relative' : 'fixed'}
        flexShrink={0}
        bottom={0}
        left={0}
        right={0}
        zIndex={10}
        bg="surfaceBg"
        borderTopWidth="1px"
        borderTopColor="borderSubtle"
        sx={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        data-testid="mobile-bottom-nav"
      >
          <HStack as="ul" listStyleType="none" spacing={0} w="100%">
            {navItems.map((item, index) => {
              const isActive = router.pathname === item.href;
              return (
                <React.Fragment key={item.href}>
                <Box as="li" flex="1" minW={0} overflowWrap="anywhere">
                  <NextLink prefetch={false} href={item.href} passHref legacyBehavior>
                    <Link
                      aria-label={item.label}
                      aria-current={isActive ? 'page' : undefined}
                      display="flex"
                      flexDirection="column"
                      alignItems="center"
                      justifyContent="center"
                      gap={0.5}
                      py="var(--tab-padding, 0.5rem)"
                      minH="44px"
                      position="relative"
                      color={isActive ? 'brand.500' : 'textMuted'}
                      _hover={{ color: 'brand.500', textDecoration: 'none' }}
                    >
                      <Box position="relative">
                        <ThemeIcon name={item.domain} size={22} aria-hidden />
                        <NavigationBadge domain={item.domain} placement="tab" />
                      </Box>
                      <Text fontSize="2xs" fontWeight={isActive ? 'semibold' : 'normal'}>
                        {item.label}
                      </Text>
                    </Link>
                  </NextLink>
                </Box>
                {/* Keep the scanner out of the header menu's navItems. */}
                {index === 0 && <QrScanFab />}
                </React.Fragment>
              );
            })}
          </HStack>
      </Box>

      {/* Footer — legal links at the very bottom of every page, except the two
          open-chat pages (DM thread, group chat) where the composer owns the
          bottom of the viewport. */}
      {!isChat && (
        <Box as="footer" borderTopWidth="1px" borderTopColor="borderSubtle" py={4}>
          <Container maxW="container.xl">
            <Flex justify="center">
              <NextLink prefetch={false} href="/imprint" passHref legacyBehavior>
                <Link
                  fontSize="sm"
                  color="textMuted"
                  _hover={{ color: 'brand.500', textDecoration: 'underline' }}
                  data-testid="footer-imprint-link"
                >
                  {copy.layout.imprintLink}
                </Link>
              </NextLink>
            </Flex>
          </Container>
        </Box>
      )}
    </Box>
  );
}
