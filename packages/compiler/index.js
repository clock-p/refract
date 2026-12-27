"use strict";

const containers = require("./container-plugin");
const optional = require("./optional-plugin");

module.exports = function init(modules) {
  return {
    create(info) {
      const languageService = containers(modules).create(info);
      if (info.config?.optionalChain === false) return languageService;
      return optional(modules).create({ ...info, languageService });
    },
  };
};
