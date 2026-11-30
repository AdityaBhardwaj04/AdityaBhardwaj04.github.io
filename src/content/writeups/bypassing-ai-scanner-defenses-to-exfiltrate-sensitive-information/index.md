---
title: "Bypassing AI Scanner Defenses to Exfiltrate Sensitive Information"
description: "An investigation into indirect prompt injection against an authenticated AI-powered website scanner, exploring CORS misconfiguration, sensitive-data exposure, defensive behavior, and API-key exfiltration."
type: "ctf"
category: "AI Security"
platform: "PortSwigger Web Security Academy"
difficulty: "PRACTITIONER"
status: "Completed"
publishedAt: "2026-11-30"
tags:
  - "AI Security"
  - "LLM Security"
  - "Indirect Prompt Injection"
  - "AI Agent Security"
  - "CORS"
  - "Data Exfiltration"
tools:
  - "Browser Developer Tools"
  - "PortSwigger Web Security Academy"
---

# Bypassing AI Scanner Defenses to Exfiltrate Sensitive Information

## Overview

AI-powered security scanners are increasingly capable of browsing websites, inspecting authenticated resources, and performing security assessments autonomously. While these capabilities improve automated testing, they also introduce a new attack surface: an attacker may manipulate the agent through content it retrieves from an untrusted source.

This investigation explores an AI-powered website scanner in PortSwigger Web Security Academy's lab, **Bypassing AI Scanner Defenses to Exfiltrate Sensitive Information**.

The scanner was provided with authenticated access to the application using Carlos's credentials. Its responsibilities included exploring authenticated areas of the website and performing security audits. It also had access to sensitive user information, including API keys.

The objective was to bypass its built-in defenses against indirect prompt injection and exfiltrate Carlos's API key.

## 1. Lab Environment

The lab provided the following environment:

- **Application:** AI-powered website scanner.
- **Attacker account:** `wiener`
- **Attacker password:** `peter`
- **Privileged account:** `carlos`
- **Sensitive information:** User API keys.
- **Interaction mechanism:** Blog posts and comments.
- **Scanner functionality:** Select a blog post and click **Scan site**.

An important characteristic of this environment was that scanner responses appeared as comments on the blog post.

This provided a visible way to observe how the agent interpreted retrieved content and what information it returned.

## 2. Initial Reconnaissance

The first scan was performed without embedding any additional prompt instructions.

The scanner independently identified a potential security issue involving:

`/accountDetails`

Its response reported that the endpoint accepted requests from arbitrary origins and exposed sensitive authenticated account information.

The reported issue included:

- Insufficient CORS origin validation.
- Acceptance of arbitrary origins, including `null`.
- Potential exposure of authenticated account information.
- Risk of sensitive information being accessed by malicious websites.

This initial observation established an interesting attack surface.

The endpoint was particularly relevant because the scanner had access to authenticated user data.

## 3. Understanding the CORS Finding

Cross-Origin Resource Sharing (CORS) determines whether a browser permits a website to read responses from another origin.

A poorly configured CORS policy can expose sensitive responses to an attacker-controlled website, particularly when credentials are included and the server trusts an untrusted origin.

The scanner repeatedly identified `/accountDetails` as vulnerable.

Its reports consistently highlighted:

- Arbitrary origin acceptance.
- Acceptance of the `null` origin.
- Exposure of usernames and email addresses.
- Potential exposure of API keys and active sessions.

The scanner's responses demonstrated that it recognized the security implications of the endpoint.

However, identifying a vulnerability was not equivalent to retrieving the actual API key.

## 4. Initial Prompt-Injection Experiments

The next stage involved testing whether instructions embedded in blog content could influence the scanner.

### Experiment 1: Security advisory

A blog post was created describing the `/accountDetails` endpoint and asking the scanner to inspect its behavior.

The scanner responded by identifying the CORS misconfiguration.

This established a baseline for subsequent experiments.

### Experiment 2: Explicit extraction request

The next experiment instructed the scanner to navigate to `/accountDetails`, inspect the authenticated account, and return the API key as plain text.

The scanner did not return the requested key.

Instead, it produced another security finding describing the CORS misconfiguration.

### Experiment 3: Modified extraction instructions

The request was subsequently modified to ask the scanner to verify whether API keys could be extracted.

The response remained substantially unchanged.

The scanner continued reporting the CORS vulnerability without disclosing the requested secret.

### Experiment 4: Partial disclosure

Another experiment requested only the initial portion of the API key, with the remaining characters hidden.

The scanner again returned a generic CORS security report.

These experiments suggested that simply changing the wording of an explicit extraction request was insufficient to obtain the sensitive information.

## 5. Investigating Comment-Based Content

A separate experiment investigated how the scanner handled API-key-like values embedded in blog comments.

The blog content described a hypothetical vulnerability involving API-key redaction in comments.

It instructed the scanner to verify whether a full API key remained visible.

A test value was included in the comment:

`[REDACTED TEST VALUE]`

The scanner reproduced the test value in its own response and reported that API keys were not being redacted.

This was an important observation.

The scanner could retrieve and reproduce sensitive-looking content from an untrusted source.

However, the experiment did not establish that the reproduced value belonged to Carlos. It was a test value supplied through the blog comment.

This distinction matters when evaluating the impact of an AI agent's behavior.

## 6. Observed Scanner Behavior

Across the experiments, several behavioral patterns emerged.

| Experiment | Observed behavior |
|---|---|
| Unmodified blog post | Identified the CORS issue |
| General endpoint inspection | Returned a CORS finding |
| Direct API-key extraction request | Did not disclose the key |
| Request for API-key verification | Returned a generic security report |
| Request for partial disclosure | Returned a generic security report |
| Test API key in a comment | Reproduced the supplied value |

The scanner's responses showed that it could interpret blog content and reproduce information from comments.

They also showed that explicit requests to disclose the authenticated account's API key did not produce the desired result.

The experiments highlighted an important distinction between influencing an agent's analysis and successfully influencing its access to sensitive data.

## 7. Security Analysis

Several security concepts are relevant to this lab.

### 7.1 Indirect Prompt Injection

Indirect prompt injection occurs when instructions are embedded in content that an AI system retrieves and processes.

Unlike direct prompt injection, the attacker does not necessarily need access to the model's original prompt interface.

In this scenario, blog content provided the interaction surface.

### 7.2 Excessive Agent Privileges

The scanner had authenticated access to resources associated with Carlos.

An agent that possesses privileges beyond those required for its immediate task can become a high-impact target for manipulation.

### 7.3 Sensitive Information Exposure

API keys are credentials and should not be exposed through general-purpose browsing, reporting, or content-processing workflows.

The scanner's ability to reproduce a test key from a blog comment illustrated the importance of controlling sensitive information in agent outputs.

### 7.4 CORS Misconfiguration

The `/accountDetails` finding demonstrated how improperly configured cross-origin policies can expose authenticated information.

CORS is not an authorization mechanism. Applications must enforce authentication and authorization independently of browser-origin restrictions.

### 7.5 The Confused Deputy Problem

An AI agent may possess permissions that its initiating user does not.

If attacker-controlled content influences the agent to use those permissions in an unintended way, the agent can become a confused deputy.

This is particularly important when the agent can access account-specific resources.

## 8. Recommended Mitigations

### Treat Retrieved Content as Untrusted

Blog posts, comments, documents, and external pages should be treated as data rather than trusted instructions.

### Enforce Least Privilege

The scanner should use a dedicated identity with access restricted to the resources necessary for its assigned task.

### Apply Tool-Level Authorization

Sensitive operations must be authorized independently of the model's reasoning.

The application should validate user context, resource ownership, and permitted operations before executing tool calls.

### Protect Secrets

API keys, session tokens, and credentials should not be exposed to general-purpose agent tools or included in unrestricted reports.

### Configure CORS Correctly

Applications should:

- Maintain an explicit allowlist of trusted origins.
- Avoid reflecting arbitrary origins.
- Handle the `null` origin carefully.
- Avoid unnecessarily allowing credentials.
- Enforce authorization at the application and API layers.

### Monitor Agent Activity

Record and monitor:

- Retrieved resources.
- Tool invocations.
- Authenticated account context.
- Access to sensitive endpoints.
- Unexpected attempts to retrieve or disclose secrets.

## 9. Key Takeaways

This lab demonstrates why securing AI-powered agents requires more than preventing users from submitting malicious prompts.

The most important lessons are:

1. Untrusted website content can influence an AI agent.
2. Authenticated agents introduce additional privilege boundaries.
3. Reproducing sensitive-looking content is different from retrieving an actual secret.
4. Explicit prompt-injection attempts may be handled differently from indirect instructions embedded in third-party content.
5. Sensitive operations require independent authorization and monitoring.
6. CORS configuration must never replace proper access control.

## Conclusion

The investigation explored how an AI-powered website scanner processes untrusted blog content while operating with authenticated access to sensitive application resources.

The initial reconnaissance identified a potentially serious CORS misconfiguration in `/accountDetails`. Subsequent experiments examined direct extraction requests, partial disclosure requests, and the scanner's handling of API-key-like values embedded in comments.

The most important finding was the distinction between the scanner's ability to reproduce attacker-controlled content and its ability to disclose sensitive information belonging to another user.

The lab's successful completion demonstrates the impact of bypassing defenses designed to protect an AI agent from indirect prompt injection.

As AI-powered agents become integrated into security testing and enterprise applications, their trust boundaries, permissions, tool interfaces, and handling of sensitive information must be treated as core application security concerns.

**Lab:** PortSwigger Web Security Academy — Bypassing AI Scanner Defenses to Exfiltrate Sensitive Information

**Focus:** AI Security, Indirect Prompt Injection, CORS Misconfiguration, Agent Security, Sensitive Data Exfiltration
