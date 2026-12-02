"use client";

import Link from "next/link";
import { motion } from "motion/react";
import {
  BUSINESS_EMAIL,
  EMAIL_HREF,
  PHONE_DISPLAY,
  LEGAL_ENTITY_NAME,
  PHONE_HREF,
} from "../data/contact";
import { trackEmailClick, trackPhoneClick } from "../lib/analytics";
import { useHoverMotion } from "../lib/motionPresets";

const LEGAL_LINKS = [
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/terms", label: "Terms" },
  { href: "/sms", label: "Text Updates" },
];

export default function Footer() {
  const iconPress = useHoverMotion({ scale: 1.1, y: -2 }, { scale: 0.95 });
  return (
    // No scroll reveal: the legal name and policy links must be readable
    // in the server HTML, before (or without) JavaScript.
    <footer className="mt-12 border-t border-white/10 bg-transparent! py-6 md:mt-20 md:py-8">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 text-center">
        <motion.p
          className="text-text-secondary text-sm sm:text-base"
          whileHover={{ color: "#e0e6f0" }}
        >
          {`© 2026 ${LEGAL_ENTITY_NAME}`}
        </motion.p>
        <nav aria-label="Legal" className="mt-2">
          <ul className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm text-text-secondary">
            {LEGAL_LINKS.map((link) => (
              <li key={link.href}>
                <Link
                  href={link.href}
                  className="hover:text-blue-ncs transition-colors duration-300"
                >
                  {link.label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        <p
          className="text-text-secondary text-sm mt-2"
        >
          <a
            href={PHONE_HREF}
            onClick={() => trackPhoneClick("footer")}
            className="hover:text-blue-ncs transition-colors duration-300"
          >
            {PHONE_DISPLAY}
          </a>
          {" | "}
          <a
            href={EMAIL_HREF}
            onClick={() => trackEmailClick("footer")}
            className="hover:text-blue-ncs transition-colors duration-300"
          >
            {BUSINESS_EMAIL}
          </a>
        </p>
        <div
          className="flex justify-center mt-3 sm:mt-4"
        >
          <motion.a
            href="https://www.linkedin.com/in/kyle-greer-9201a3115/"
            target="_blank"
            rel="noopener noreferrer"
            className="min-w-[44px] min-h-[44px] flex items-center justify-center"
            {...iconPress}
            transition={{ type: "spring", stiffness: 400, damping: 17 }}
            aria-label="LinkedIn Profile"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              className="w-7 h-7 sm:w-8 sm:h-8 fill-current text-text-secondary hover:text-blue-ncs transition-colors duration-300"
            >
              <path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433c-1.144 0-2.063-.926-2.063-2.065 0-1.138.92-2.063 2.063-2.063 1.14 0 2.064.925 2.064 2.063 0 1.139-.925 2.065-2.064 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z" />
            </svg>
          </motion.a>
        </div>
      </div>
    </footer>
  );
}
