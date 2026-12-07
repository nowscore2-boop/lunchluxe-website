(() => {
  const base = (window.LUNCHLUXE_API_URL || "").replace(/\/$/, "");
  const section = document.getElementById("reviews");
  const list = document.querySelector("[data-reviews-list]");
  const status = document.querySelector("[data-reviews-status]");
  const controls = document.querySelector("[data-reviews-controls]");
  const previous = document.querySelector("[data-reviews-previous]");
  const next = document.querySelector("[data-reviews-next]");
  let offset = 0;

  function reviewCard(review) {
    const card = document.createElement("article");
    card.className = "review-card";
    const stars = document.createElement("div");
    stars.className = "review-stars";
    stars.setAttribute("role", "img");
    stars.setAttribute("aria-label", `${review.rating} out of 5 stars`);
    stars.textContent = "★".repeat(review.rating) + "☆".repeat(5 - review.rating);
    const comment = document.createElement("p");
    comment.className = "review-comment";
    comment.textContent = review.comment;
    const customer = document.createElement("div");
    customer.className = "review-customer";
    const avatar = document.createElement(review.has_photo ? "img" : "span");
    avatar.className = "review-avatar";
    if (review.has_photo) {
      avatar.src = `${base}/api/reviews/${encodeURIComponent(review.id)}/photo`;
      avatar.alt = "";
      avatar.loading = "lazy";
    } else {
      avatar.textContent = review.name.charAt(0).toUpperCase();
      avatar.setAttribute("aria-hidden", "true");
    }
    const name = document.createElement("strong");
    name.textContent = review.name;
    customer.append(avatar, name);
    card.append(stars, comment);
    if (review.has_meal_photo) {
      const link = document.createElement("a");
      link.className = "review-meal-photo-link";
      link.href = `${base}/api/reviews/${encodeURIComponent(review.id)}/meal-photo`;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.setAttribute("aria-label", `View food or delivery photo shared with ${review.name}'s review`);
      const image = document.createElement("img");
      image.className = "review-meal-photo";
      image.src = link.href;
      image.alt = "";
      image.loading = "lazy";
      link.append(image);
      card.append(link);
    }
    card.append(customer);
    return card;
  }

  async function load(requestedOffset) {
    const previousDisabled = previous.disabled;
    const nextDisabled = next.disabled;
    previous.disabled = true;
    next.disabled = true;
    status.textContent = "Loading reviews…";
    try {
      if (!base) throw new Error("Reviews API is not configured.");
      const response = await fetch(`${base}/api/reviews?offset=${requestedOffset}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error(`Reviews request failed (${response.status}).`);
      const result = await response.json();
      if (!Array.isArray(result.items) || typeof result.hasMore !== "boolean") throw new Error("Invalid reviews response.");
      offset = requestedOffset;
      list.replaceChildren(...result.items.map(reviewCard));
      status.textContent = result.items.length ? "" : "No customer reviews have been added yet.";
      if (!result.items.length && offset === 0) section.hidden = true;
      controls.hidden = offset === 0 && !result.hasMore;
      previous.disabled = offset === 0;
      next.disabled = !result.hasMore;
    } catch (error) {
      console.error("Could not load customer reviews:", error);
      status.textContent = "Customer reviews are temporarily unavailable.";
      if (offset === 0 && !list.children.length) section.hidden = true;
      previous.disabled = previousDisabled;
      next.disabled = nextDisabled;
    }
  }
  previous.addEventListener("click", () => load(Math.max(0, offset - 6)));
  next.addEventListener("click", () => load(offset + 6));
  load(0);
})();
