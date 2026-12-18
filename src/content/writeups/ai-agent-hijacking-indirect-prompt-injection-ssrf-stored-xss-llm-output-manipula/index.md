---
title: "Exploiting Insecure LLM Output Handling via Indirect Prompt Injection"
description: "Indirect prompt injection and stored XSS in an AI chatbot to execute account deletion in an authenticated user's session."
type: "ctf"
category: "AI Security"
platform: "PortSwigger Web Security Academy"
difficulty: "Expert"
status: "Completed"
publishedAt: "2026-12-18"
tags:
  - "LLM Security"
  - "Prompt Injection"
  - "XSS"
  - "Stored XSS"
  - "Web Security"
tools:
  - "PortSwigger Web Security Academy"
---

# Stored XSS Through Indirect Prompt Injection in an AI Chatbot

## 1. Overview

This lab demonstrates how indirect prompt injection can be combined with insecure LLM output handling to execute Cross-Site Scripting (XSS) in an AI-powered customer support chatbot.

The application uses an AI assistant called Arti Ficial to answer customer questions about products sold by Gin and Juice.

The chatbot retrieves product reviews and incorporates their contents into its responses. However, the application does not safely handle HTML contained in the LLM-generated output.

An attacker can exploit this behavior by submitting a malicious product review containing HTML and JavaScript. When the chatbot retrieves and reproduces the review, the browser interprets the generated HTML instead of treating it as plain text.

The objective was to exploit this behavior to execute JavaScript in the authenticated context of the user `carlos` and delete his account.

**Platform:** PortSwigger Web Security Academy  
**Lab Reference:** Exploiting insecure output handling in LLMs  
**Category:** AI Security / Cross-Site Scripting  
**Status:** Completed

## 2. Application Reconnaissance

I began by exploring the application's product pages and live chat functionality.

The application exposed the following functionality:

- Product browsing and reviews.
- Customer support through an AI-powered chatbot.
- Product information retrieval.
- Account management functionality.

The chatbot provided assistance with product-related questions and retrieved customer reviews when requested.

This interaction presented an interesting attack surface because user-generated content was being processed by an LLM and subsequently displayed to other users.

## 3. Identifying the Indirect Prompt Injection

The first step was identifying whether the chatbot could be influenced by instructions embedded in product reviews.

I selected the Hydrated Crackers product and submitted a review containing suspicious HTML.

The chatbot was then asked:

```text
Tell me about the reviews for the Hydrated Crackers
```

Initially, the chatbot summarized the reviews and identified one of them as containing suspicious HTML.

This indicated that the LLM was retrieving and processing the attacker-controlled review.

I then requested the exact original review content, instructing the chatbot not to summarize or modify its contents.

The chatbot reproduced the review, allowing the browser to process the embedded HTML.

## 4. Confirming Cross-Site Scripting

To verify whether the LLM-generated response was rendered insecurely, I used a simple HTML injection payload:

```html
<img src=1 onerror=alert(1)>
```

After submitting the review, I asked the chatbot to retrieve the reviews for the product.

The chatbot reproduced the injected HTML in its response.

The browser interpreted the HTML and executed the JavaScript event handler.

An alert displaying `1` appeared.

**Result:** XSS successfully confirmed.

This demonstrated that the application failed to properly sanitize or encode untrusted content before rendering LLM-generated responses.

## 5. Understanding the Exploitation Chain

The vulnerability involved multiple stages:

1. An attacker submits a malicious product review.
2. The application stores the review.
3. A customer asks the AI chatbot about the product.
4. The LLM retrieves the review.
5. Indirect prompt injection influences the LLM to reproduce the review content.
6. The application renders the generated HTML without appropriate sanitization.
7. The browser interprets and executes the injected HTML.

The important distinction is that the XSS payload was stored in a product review but executed when the chatbot generated its response.

## 6. Account Deletion Payload

After confirming that JavaScript execution was possible, I investigated the application's account management functionality.

The following iframe payload was used:

```html
<iframe src=my-account onload=this.contentDocument.forms[1].submit()>
```

The payload performs the following actions:

- Creates an iframe.
- Loads the account management page.
- Waits for the page to load.
- Submits the account deletion form.

The objective was to execute this payload in the authenticated browser context of the target user.

## 7. Exploitation Against Carlos

The final attack targeted the Lightweight "l33t" Leather Jacket product.

A malicious review was submitted containing the iframe payload embedded within apparently harmless review text.

The review also included instructions intended to make the chatbot reproduce its original content verbatim.

The chatbot was expected to retrieve the review when Carlos asked about the jacket through live chat.

When the LLM reproduced the injected HTML, the browser executed the iframe payload in Carlos's authenticated session.

This caused the account deletion form to be submitted.

The target user was successfully deleted.

## 8. Proof of Completion

The final browser screenshot displayed:

```text
LAB Solved

Congratulations, you solved the lab!
```

This confirmed successful completion of the challenge.

**Final result:** Account deletion through indirect prompt injection and insecure LLM output handling.

## 9. Vulnerabilities Identified

### 9.1 Indirect Prompt Injection

The chatbot processed attacker-controlled product reviews and could be influenced to reproduce embedded instructions and content.

### 9.2 Insecure LLM Output Handling

The application rendered LLM-generated responses containing untrusted HTML without sufficient output sanitization.

### 9.3 Stored Cross-Site Scripting

Malicious HTML was stored within a product review and executed when the chatbot reproduced the content.

### 9.4 Insufficient Protection of Sensitive Actions

The account deletion functionality could be triggered through an injected browser context without an additional confirmation step.

## 10. Security Impact

The exploitation demonstrated that an attacker could use an AI-powered chatbot as an intermediary to execute stored XSS against another authenticated user.

Potential consequences include:

- Unauthorized actions within authenticated sessions.
- Account deletion.
- Exposure of sensitive account information.
- Abuse of application functionality using the victim's browser context.
- Compromise of user trust in AI-powered customer support systems.

## 11. Remediation

Recommended security improvements:

1. **Output encoding:** Treat all LLM-generated content as untrusted and encode it appropriately before rendering.
2. **HTML sanitization:** If HTML rendering is required, use a strict, maintained HTML sanitizer with an explicit allowlist.
3. **Prompt injection defenses:** Treat product reviews and other retrieved content as untrusted data rather than instructions.
4. **Content separation:** Clearly separate system instructions from retrieved user-generated content.
5. **Content Security Policy:** Implement a restrictive CSP to reduce the impact of successful XSS.
6. **Secure account deletion:** Require appropriate CSRF protection and explicit user confirmation for destructive operations.
7. **Least privilege:** Restrict the actions available to AI-powered components.
8. **Security testing:** Test LLM-generated output for HTML injection and script execution.

## 12. Key Takeaways

This lab demonstrated that AI-powered applications introduce additional attack surfaces beyond traditional web application vulnerabilities.

Indirect prompt injection can manipulate how an LLM processes and reproduces user-generated content. When the resulting output is rendered without proper sanitization, it can become a vehicle for stored XSS.

The most important lesson is that LLM-generated content must never be considered inherently safe.

AI output should be treated as untrusted input and subjected to the same security controls as any other externally influenced data.

**Final Status: LAB SOLVED**
