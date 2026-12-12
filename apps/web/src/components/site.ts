import type { Html } from "effect/ui/html";

/** Where Qulo's code lives. Reviewers of the portfolio start here. */
export const githubUrl = "https://github.com/ahargunyllib/qulo";

/** The bar on top of the public pages: the wordmark, which goes home. */
export const siteHeader = <Msg>(h: Html.H<Msg>) =>
  h.header
    .class("site-header")
    .children(
      h.a
        .class("wordmark wordmark-small site-home")
        .attr("href", "/")
        .children("Qulo")
    );

/** The links at the foot of the public pages. */
export const siteFooter = <Msg>(h: Html.H<Msg>) =>
  h.footer
    .class("site-footer")
    .children(
      h.p
        .class("muted")
        .children(
          "Qulo is free to use. Built by ",
          h.a
            .class("site-link")
            .attr("href", "https://ahargunyllib.dev")
            .children("ahargunyllib"),
          "."
        ),
      h.nav
        .attr("aria-label", "About Qulo")
        .children(
          h.ul
            .class("site-links")
            .children(
              h.li.children(
                h.a
                  .class("site-link")
                  .attr("href", "/privacy")
                  .children("Privacy")
              ),
              h.li.children(
                h.a.class("site-link").attr("href", "/terms").children("Terms")
              ),
              h.li.children(
                h.a
                  .class("site-link")
                  .attr("href", githubUrl)
                  .children("GitHub")
              )
            )
        )
    );
