// Android Chromium before 97 lacks some of the collection helpers used during startup.
if (!Object.hasOwn) Object.defineProperty(Object, 'hasOwn', { configurable: true, writable: true,
  value: function (object: object, key: PropertyKey) { return Object.prototype.hasOwnProperty.call(object, key) } })
if (!Array.prototype.at) Object.defineProperty(Array.prototype, 'at', { configurable: true, writable: true,
  value: function<T>(this: readonly T[], index: number) {
    var offset = Math.trunc(index) || 0
    return this[offset < 0 ? this.length + offset : offset]
  } })
if (!Array.prototype.findLast) Object.defineProperty(Array.prototype, 'findLast', { configurable: true, writable: true,
  value: function<T>(this: readonly T[], match: (value: T | undefined, index: number, array: readonly T[]) => unknown, receiver?: unknown) {
    for (var i = this.length - 1; i >= 0; i--) if (match.call(receiver, this[i], i, this)) return this[i]
    return undefined
  } })
