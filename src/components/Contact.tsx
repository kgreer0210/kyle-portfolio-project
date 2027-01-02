"use client";

import { motion } from "motion/react";
import { useEffect, useRef, useState, FormEvent } from "react";
import { CONSULT_CALL_URL, PHONE_DISPLAY, PHONE_HREF } from "../data/contact";
import { IDX_SUBJECT } from "../data/idx";
import { services } from "../data/services";
import { useHoverMotion, useReveal } from "../lib/motionPresets";
import {
  trackBookCallClick,
  trackLead,
  trackPhoneClick,
} from "../lib/analytics";
import { pollContactTier } from "../lib/contactTierPolling";
import {
  GENERAL_INQUIRY_SUBJECT,
  resolveContactSubject,
} from "../lib/idxContact";

interface FormData {
  name: string;
  email: string;
  subject: string;
  message: string;
  website?: string; // Honeypot field
}

interface FormErrors {
  name?: string;
  email?: string;
  subject?: string;
  message?: string;
}

interface ContactProps {
  initialSubject?: string;
}

export default function Contact({ initialSubject }: ContactProps) {
  const { section, mount } = useReveal();
  const cardHover = useHoverMotion({ scale: 1.01 });
  const submitPress = useHoverMotion({ scale: 1.05, y: -3 }, { scale: 0.95 });
  const serviceTitles = services.map((service) => service.title);
  const resolvedSubject = resolveContactSubject(initialSubject, serviceTitles);
  const [formData, setFormData] = useState<FormData>({
    name: "",
    email: "",
    subject: resolvedSubject,
    message: "",
    website: "", // Honeypot field - should remain empty
  });
  const [errors, setErrors] = useState<FormErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStatus, setSubmitStatus] = useState<{
    type: "success" | "error" | null;
    message: string;
    tier?: "high" | "medium" | "low";
  }>({ type: null, message: "" });
  const tierPoll = useRef<AbortController | null>(null);

  useEffect(() => () => tierPoll.current?.abort(), []);

  const validateForm = (): boolean => {
    const newErrors: FormErrors = {};

    if (!formData.name.trim()) {
      newErrors.name = "Name is required";
    } else if (formData.name.length > 100) {
      newErrors.name = "Name must be less than 100 characters";
    }

    if (!formData.email.trim()) {
      newErrors.email = "Email is required";
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(formData.email)) {
      newErrors.email = "Please enter a valid email address";
    } else if (formData.email.length > 255) {
      newErrors.email = "Email must be less than 255 characters";
    }

    if (!formData.subject) {
      newErrors.subject = "Please select a service";
    }

    if (!formData.message.trim()) {
      newErrors.message = "Message is required";
    } else if (formData.message.length > 5000) {
      newErrors.message = "Message must be less than 5000 characters";
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleInputChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    // Clear error for this field when user starts typing
    if (errors[name as keyof FormErrors]) {
      setErrors((prev) => ({ ...prev, [name]: undefined }));
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    tierPoll.current?.abort();
    setSubmitStatus({ type: null, message: "" });

    if (!validateForm()) {
      return;
    }

    setIsSubmitting(true);

    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          name: formData.name,
          email: formData.email,
          subject: formData.subject,
          message: formData.message,
          website: formData.website, // Honeypot field
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || "Failed to send message");
      }

      // A Lead counts only once the Message has actually sent.
      trackLead({ subject: formData.subject, ctaLocation: "contact_page" });

      setSubmitStatus({
        type: "success",
        message:
          data.message ||
          "Thank you for your message! I'll get back to you soon.",
        tier: data.tier,
      });

      // The tier is worked out after the response; upgrade the panel if
      // this turns out to be a high-intent lead.
      if (typeof data.tierRef === "string") {
        const poll = new AbortController();
        tierPoll.current = poll;
        void pollContactTier(data.tierRef, poll.signal).then((tier) => {
          if (tier && !poll.signal.aborted) {
            setSubmitStatus((status) => ({ ...status, tier }));
          }
        });
      }

      // Reset form
      setFormData({
        name: "",
        email: "",
        subject: "",
        message: "",
        website: "",
      });
    } catch (error) {
      setSubmitStatus({
        type: "error",
        message:
          error instanceof Error
            ? error.message
            : "An unexpected error occurred. Please try again later.",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <motion.section
      id="contact"
      className="pb-12 md:py-20"
      {...section}
    >
      <motion.div
        className="card bg-oxford-blue/90 backdrop-blur-sm border border-penn-blue p-4 sm:p-6 md:p-8 rounded-2xl shadow-xl max-w-3xl mx-auto"
        {...cardHover}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
      >
        <h2
          className="text-2xl sm:text-3xl font-bold text-text-headings mb-4 md:mb-6 drop-shadow-lg text-center"
        >
          Let&apos;s Work Together
        </h2>
        <p
          className="text-text-secondary text-base sm:text-lg mb-6 md:mb-8 text-center"
        >
          Have an idea you keep coming back to?{" "}
          <a
            href={CONSULT_CALL_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => trackBookCallClick("contact_page")}
            className="text-blue-ncs hover:text-lapis-lazuli underline underline-offset-4"
          >
            Book a 30-min call
          </a>
          , call me at{" "}
          <a
            href={PHONE_HREF}
            onClick={() => trackPhoneClick("contact_page")}
            className="text-blue-ncs hover:text-lapis-lazuli underline underline-offset-4"
          >
            {PHONE_DISPLAY}
          </a>
          , or send details through this form, whatever’s easiest. I work
          with clients wherever they’re located.
        </p>

        <div
          className="bg-rich-black/30 border border-blue-ncs/20 rounded-xl p-4 sm:p-5 mb-6 md:mb-8 text-text-primary text-sm sm:text-base"
        >
          <p className="font-semibold text-blue-ncs mb-2">What to include:</p>
          <ul className="list-disc list-inside space-y-2 text-text-secondary">
            <li>Your goal and the problem to solve</li>
            <li>Timeline or launch window</li>
            <li>Budget range and any must-have tools</li>
          </ul>
        </div>

        <form
          onSubmit={handleSubmit}
          className="space-y-4 md:space-y-6"
          // Prevent password managers (e.g., LastPass) from injecting extra DOM before hydration
          data-lpignore="true"
          autoComplete="off"
        >
          {/* Name Field */}
          <div>
            <label
              htmlFor="name"
              className="block text-text-primary mb-2 font-medium text-sm sm:text-base"
            >
              Name <span className="text-blue-ncs">*</span>
            </label>
            <input
              type="text"
              id="name"
              name="name"
              value={formData.name}
              onChange={handleInputChange}
              className="w-full pl-4 pr-12 sm:px-4 py-3 sm:py-3 rounded-lg bg-rich-black text-text-primary border border-penn-blue focus:border-blue-ncs focus:outline-none transition-colors duration-300 text-base"
              placeholder="Your name"
              disabled={isSubmitting}
            />
            {errors.name && (
              <p className="mt-1 text-sm text-red-400">{errors.name}</p>
            )}
          </div>

          {/* Email Field */}
          <div>
            <label
              htmlFor="email"
              className="block text-text-primary mb-2 font-medium text-sm sm:text-base"
            >
              Email <span className="text-blue-ncs">*</span>
            </label>
            <input
              type="email"
              id="email"
              name="email"
              value={formData.email}
              onChange={handleInputChange}
              className="w-full pl-4 pr-12 sm:px-4 py-3 sm:py-3 rounded-lg bg-rich-black text-text-primary border border-penn-blue focus:border-blue-ncs focus:outline-none transition-colors duration-300 text-base"
              placeholder="your.email@example.com"
              disabled={isSubmitting}
            />
            {errors.email && (
              <p className="mt-1 text-sm text-red-400">{errors.email}</p>
            )}
          </div>

          {/* Service / Subject Field */}
          <div>
            <label
              htmlFor="subject"
              className="block text-text-primary mb-2 font-medium text-sm sm:text-base"
            >
              Service <span className="text-blue-ncs">*</span>
            </label>
            <select
              id="subject"
              name="subject"
              value={formData.subject}
              onChange={handleInputChange}
              className="w-full px-4 py-3 rounded-lg bg-rich-black text-text-primary border border-penn-blue focus:border-blue-ncs focus:outline-none transition-colors duration-300 text-base appearance-none cursor-pointer disabled:opacity-50"
              disabled={isSubmitting}
            >
              <option value="" disabled>Select a service...</option>
              {services.map((s) => (
                <option key={s.title} value={s.title}>
                  {s.title}
                </option>
              ))}
              <option value={IDX_SUBJECT}>{IDX_SUBJECT}</option>
              <option value={GENERAL_INQUIRY_SUBJECT}>
                {GENERAL_INQUIRY_SUBJECT}
              </option>
            </select>
            {errors.subject && (
              <p className="mt-1 text-sm text-red-400">{errors.subject}</p>
            )}
          </div>

          {/* Message Field */}
          <div>
            <label
              htmlFor="message"
              className="block text-text-primary mb-2 font-medium text-sm sm:text-base"
            >
              Message <span className="text-blue-ncs">*</span>
            </label>
            <textarea
              id="message"
              name="message"
              value={formData.message}
              onChange={handleInputChange}
              rows={6}
              className="w-full pl-4 pr-12 sm:px-4 py-3 sm:py-3 rounded-lg bg-rich-black text-text-primary border border-penn-blue focus:border-blue-ncs focus:outline-none transition-colors duration-300 resize-y text-base"
              placeholder="Tell me about your project..."
              disabled={isSubmitting}
            />
            {errors.message && (
              <p className="mt-1 text-sm text-red-400">{errors.message}</p>
            )}
          </div>

          {/* Honeypot Field - Hidden from users, visible to bots */}
          <div
            style={{
              position: "absolute",
              left: "-9999px",
              opacity: 0,
              pointerEvents: "none",
            }}
            aria-hidden="true"
          >
            <label htmlFor="website">Website</label>
            <input
              type="text"
              id="website"
              name="website"
              tabIndex={-1}
              autoComplete="off"
              value={formData.website}
              onChange={handleInputChange}
            />
          </div>

          {/* Submit Button */}
          <div
            className="flex justify-center"
          >
            <motion.button
              type="submit"
              disabled={isSubmitting}
              className="btn-primary px-6 sm:px-8 py-3 sm:py-4 rounded-lg font-medium text-base sm:text-lg hover:bg-lapis-lazuli transition-[background-color,box-shadow] duration-300 shadow-lg hover:shadow-xl disabled:opacity-50 disabled:cursor-not-allowed w-full sm:w-auto min-h-11"
              {...(isSubmitting ? {} : submitPress)}
              transition={{ type: "spring", stiffness: 400, damping: 17 }}
            >
              {isSubmitting ? "Sending..." : "Send me a message"}
            </motion.button>
          </div>

          {/* Status Messages */}
          {submitStatus.type === "error" && (
            <motion.div
              className="p-4 rounded-lg bg-red-900/30 border border-red-500 text-red-200"
              {...mount}
            >
              <p className="text-center">{submitStatus.message}</p>
            </motion.div>
          )}
          {submitStatus.type === "success" && submitStatus.tier === "high" && (
            <motion.div
              className="p-5 rounded-lg bg-green-900/30 border border-green-500 text-green-100 text-center"
              {...mount}
            >
              <p className="font-semibold text-lg mb-2">
                Thanks — this sounds like a great fit.
              </p>
              <p className="mb-4 text-green-200">
                Want to skip the email thread and grab a time on my calendar
                now? I&apos;ll review the details before we hop on.
              </p>
              <a
                href={CONSULT_CALL_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackBookCallClick("contact_page")}
                className="inline-block btn-primary px-6 py-3 rounded-lg font-medium hover:bg-lapis-lazuli transition-[background-color,box-shadow] duration-300 shadow-lg hover:shadow-xl"
              >
                Book a 30-min call
              </a>
            </motion.div>
          )}
          {submitStatus.type === "success" && submitStatus.tier !== "high" && (
            <motion.div
              className="p-4 rounded-lg bg-green-900/30 border border-green-500 text-green-200"
              {...mount}
            >
              <p className="text-center">{submitStatus.message}</p>
            </motion.div>
          )}
        </form>
      </motion.div>
    </motion.section>
  );
}
